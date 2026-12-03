import { DatabaseError } from "pg"
import type { Appointment, Charge, ChargeLine, HandoverStatus } from "../../shared/api"
import { audit, HttpError, one, requireRole, transaction, type Context, type Query } from "../platform"
import {
  appointmentFields, appointmentJoins, asAppointment, getAppointment, getEncounterAppointment,
  invalidTransition, requireAssignedClinician, setAppointmentStatus, staleRevision, type AppointmentRow,
} from "./appointments"
import { body, invalid, positiveRevision, practiceTimeZone, requiredText } from "./input"

type ChargeVersion = Omit<Charge, "reference"> & {
  reason: string | null
  supersedesRevision: number | null
  priorInvoiceReference: string | null
}

export const currentChargeJoin = `
  LEFT JOIN LATERAL (
    SELECT account.encounter_id AS "visitId", approved.revision, approved.lines, approved.reason,
      approved.supersedes_revision AS "supersedesRevision",
      approved.prior_invoice_reference AS "priorInvoiceReference",
      COALESCE(receipt.status, 'pending') AS status, account.invoice_reference AS "invoiceReference"
    FROM charge_account account
    JOIN LATERAL (
      SELECT revision, lines, reason, supersedes_revision, prior_invoice_reference
      FROM charge_revision
      WHERE practice_id = account.practice_id AND encounter_id = account.encounter_id
      ORDER BY revision DESC LIMIT 1
    ) approved ON TRUE
    LEFT JOIN LATERAL (
      SELECT status FROM charge_handover_event
      WHERE practice_id = account.practice_id AND encounter_id = account.encounter_id
        AND revision = approved.revision
      ORDER BY id DESC LIMIT 1
    ) receipt ON TRUE
    WHERE account.practice_id = e.practice_id AND account.encounter_id = e.id
  ) current_charge ON TRUE
`

function chargeReference(visitId: string) {
  return `PR-${visitId}`
}

function asCharge({ visitId, revision, lines, status, invoiceReference }: ChargeVersion): Charge {
  return { visitId, reference: chargeReference(visitId), revision, lines, status, invoiceReference }
}

async function getCurrentCharge(db: Query, practiceId: string, id: string) {
  const { charge } = await one<{ charge: ChargeVersion | null }>(db, `
    SELECT row_to_json(current_charge) AS charge FROM encounter e ${currentChargeJoin}
    WHERE e.practice_id = $1 AND e.id = $2
  `, [practiceId, id])
  return charge
}

function checkoutEligible(appointment: Appointment) {
  return appointment.status === "ready_for_checkout" || appointment.status === "closed"
}

function approvedCharge(charge: ChargeVersion | null): ChargeVersion {
  if (!charge) invalidTransition("The clinician must approve the charge before handover.")
  return charge
}

function parseLines(input: unknown): ChargeLine[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
    invalid("Send between one and 100 charge lines.")
  }
  let total = 0
  return input.map((line: unknown) => {
    if (!line || typeof line !== "object" || Array.isArray(line)
      || Object.keys(line).some((key) => !["description", "amountCents", "code"].includes(key))) {
      invalid("A charge line must contain a description, amount in cents and optional code.")
    }
    const { description, amountCents, code } = line as Record<string, unknown>
    if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents < 0) {
      invalid("Charge amounts must be non-negative integers in cents.")
    }
    total += amountCents
    if (!Number.isSafeInteger(total)) invalid("The charge total exceeds the supported amount.")
    const result = { description: requiredText(description, "description", 250), amountCents }
    return code === undefined ? result : { ...result, code: requiredText(code, "code", 64) }
  })
}

function sameLines(saved: ChargeLine[], submitted: ChargeLine[]) {
  return saved.length === submitted.length && saved.every((line, i) =>
    line.description === submitted[i].description && line.amountCents === submitted[i].amountCents
      && line.code === submitted[i].code)
}

export async function getCharge(context: Context, id: string): Promise<{ charge: Charge | null }> {
  const { actor, db } = context
  requireRole(actor, "clinician", "reception", "billing")
  const appointment = await getEncounterAppointment(db, actor.practiceId, id)
  if (!actor.roles.includes("clinician") || appointment.clinicianId !== actor.userId) {
    requireRole(actor, "reception", "billing")
    if (!checkoutEligible(appointment)) {
      throw new HttpError(403, "forbidden", "The charge is available to checkout staff after the consultation ends.")
    }
  }
  const charge = await getCurrentCharge(db, actor.practiceId, id)
  return { charge: charge ? asCharge(charge) : null }
}

export async function approveCharge(request: Request, context: Context, id: string): Promise<Charge> {
  const { actor, db } = context
  requireRole(actor, "clinician")
  const input = await body(request, "revision", "lines", "reason")
  const expectedRevision = input.revision === null ? null : positiveRevision(input.revision)
  const lines = parseLines(input.lines)
  const reason = input.reason === undefined ? null : requiredText(input.reason, "reason", 500)

  return transaction(db, async (tx) => {
    const appointment = await getEncounterAppointment(tx, actor.practiceId, id, true)
    requireAssignedClinician(actor, appointment)
    const current = await getCurrentCharge(tx, actor.practiceId, id)
    if (current && expectedRevision === current.supersedesRevision && reason === current.reason
      && sameLines(current.lines, lines)) {
      return asCharge(current)
    }
    if (expectedRevision !== (current?.revision ?? null)) staleRevision()
    if (current) {
      if (!reason && sameLines(current.lines, lines)) return asCharge(current)
      if (!reason) invalid("A correction requires a reason.")
      if (current.status === "uncertain" || current.status === "exported") {
        throw new HttpError(409, "handover_unresolved", "Reconcile the previous handover before correcting this charge.")
      }
    } else {
      await tx.query("INSERT INTO charge_account (practice_id, encounter_id) VALUES ($1, $2)",
        [actor.practiceId, id])
    }

    const revision = (current?.revision ?? 0) + 1
    await tx.query(`
      INSERT INTO charge_revision (
        practice_id, encounter_id, revision, supersedes_revision, lines, reason, prior_invoice_reference, approved_by
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
    `, [actor.practiceId, id, revision, current?.revision ?? null, JSON.stringify(lines), reason,
      current?.invoiceReference ?? null, actor.userId])
    await audit(tx, actor, current ? "charge.corrected" : "charge.approved", "charge", `${id}/${revision}`)
    return {
      visitId: id, reference: chargeReference(id), revision, lines,
      status: "pending", invoiceReference: current?.invoiceReference ?? null,
    }
  })
}

export async function getCheckout(context: Context): Promise<{ items: { appointment: Appointment; charge: Charge | null }[] }> {
  const { actor, db } = context
  requireRole(actor, "reception", "billing")
  const { rows } = await db.query<AppointmentRow & { charge: ChargeVersion | null }>(`
    SELECT ${appointmentFields}, row_to_json(current_charge) AS charge
    ${appointmentJoins} ${currentChargeJoin}
    WHERE a.practice_id = $1 AND (a.status = 'ready_for_checkout'
      OR (a.status = 'closed' AND current_charge.status <> 'accepted'))
    ORDER BY a.starts_at, a.id
  `, [actor.practiceId])
  return { items: rows.map((row) => ({ appointment: asAppointment(row), charge: row.charge ? asCharge(row.charge) : null })) }
}

export async function downloadHandover(context: Context, id: string): Promise<Response> {
  const { actor, db } = context
  requireRole(actor, "reception", "billing")
  const snapshot = await transaction(db, async (tx) => {
    const appointment = await getEncounterAppointment(tx, actor.practiceId, id, true)
    if (!checkoutEligible(appointment)) invalidTransition("End the consultation before handing over its charge.")
    const charge = approvedCharge(await getCurrentCharge(tx, actor.practiceId, id))
    if (charge.status === "uncertain") {
      throw new HttpError(409, "handover_unresolved", "Reconcile the uncertain handover before downloading it for resend.")
    }
    const { service_date } = await one<{ service_date: string }>(tx, `
      SELECT (started_at AT TIME ZONE $3)::date::text AS service_date
      FROM encounter WHERE practice_id = $1 AND id = $2
    `, [actor.practiceId, id, practiceTimeZone])
    await audit(tx, actor, "handover.downloaded", "charge", `${id}/${charge.revision}`)
    return {
      reference: chargeReference(id), visitId: id, revision: charge.revision,
      supersedesRevision: charge.supersedesRevision, invoiceReference: charge.priorInvoiceReference,
      patientId: appointment.patient.id, clinicianId: appointment.clinicianId, serviceDate: service_date, lines: charge.lines,
    }
  })
  return Response.json(snapshot, { headers: {
    "Content-Disposition": `attachment; filename="${snapshot.reference}-r${snapshot.revision}.json"`,
    "Cache-Control": "no-store",
  } })
}

type HandoverOutcome = Exclude<HandoverStatus, "pending">
const handoverTransitions: Record<HandoverStatus, readonly HandoverOutcome[]> = {
  pending: ["exported", "accepted", "failed", "uncertain"],
  exported: ["accepted", "failed", "uncertain"],
  failed: ["exported", "accepted", "uncertain"],
  uncertain: ["accepted", "failed"],
  accepted: [],
}

export async function recordHandover(request: Request, context: Context, id: string): Promise<Charge> {
  const { actor, db } = context
  requireRole(actor, "reception", "billing")
  const input = await body(request, "revision", "status", "invoiceReference")
  const revision = positiveRevision(input.revision)
  const status = input.status
  if (status !== "exported" && status !== "accepted" && status !== "failed" && status !== "uncertain") {
    invalid("status must be exported, accepted, failed or uncertain.")
  }
  const invoiceReference = input.invoiceReference === undefined
    ? null
    : requiredText(input.invoiceReference, "invoiceReference", 160)

  return transaction(db, async (tx) => {
    const appointment = await getEncounterAppointment(tx, actor.practiceId, id, true)
    if (!checkoutEligible(appointment)) invalidTransition("End the consultation before handing over its charge.")
    const charge = approvedCharge(await getCurrentCharge(tx, actor.practiceId, id))
    if (charge.revision !== revision) staleRevision()
    if (invoiceReference && (charge.invoiceReference || charge.status === status)
      && invoiceReference !== charge.invoiceReference) {
      throw new HttpError(409, "invoice_reference_conflict", "This handover cannot change its recorded invoice reference.")
    }
    if (charge.status === status) return asCharge(charge)
    if (!handoverTransitions[charge.status].includes(status)) {
      if (charge.status === "uncertain") {
        throw new HttpError(409, "handover_unresolved", "Reconcile the uncertain handover before resending.")
      }
      invalidTransition("The current handover status cannot move to that outcome.")
    }

    const reference = charge.invoiceReference ?? invoiceReference ?? (status === "accepted" ? `MOCK-${id}` : null)
    if (reference !== charge.invoiceReference) {
      try {
        await tx.query(`
          UPDATE charge_account SET invoice_reference = $3 WHERE practice_id = $1 AND encounter_id = $2
        `, [actor.practiceId, id, reference])
      } catch (error) {
        if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "charge_account_practice_id_invoice_reference_key") {
          throw new HttpError(409, "invoice_reference_conflict", "The invoice reference belongs to another visit in this practice.")
        }
        throw error
      }
    }
    await tx.query(`
      INSERT INTO charge_handover_event (practice_id, encounter_id, revision, status, invoice_reference, recorded_by)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [actor.practiceId, id, revision, status, reference, actor.userId])
    await audit(tx, actor, `handover.${status}`, "charge", `${id}/${revision}`)
    return { ...asCharge(charge), status, invoiceReference: reference }
  })
}

export async function closeAppointment(request: Request, context: Context, id: string): Promise<Appointment> {
  const { actor, db } = context
  requireRole(actor, "reception", "billing")
  await body(request)

  return transaction(db, async (tx) => {
    const appointment = await getAppointment(tx, actor.practiceId, id, true)
    if (appointment.status === "closed") return appointment
    if (appointment.status !== "ready_for_checkout" || !appointment.encounterId) {
      invalidTransition("End the consultation before closing the appointment.")
    }
    const charge = await getCurrentCharge(tx, actor.practiceId, appointment.encounterId)
    if (charge?.status !== "accepted") invalidTransition("Record the biller's acceptance before closing the appointment.")
    return setAppointmentStatus(tx, actor, id, "closed", "appointment.closed")
  })
}

import { DatabaseError } from "pg"
import type { Actor, Appointment, AppointmentInput, AppointmentStatus, Patient } from "../../shared/api"
import { audit, HttpError, one, requireRole, transaction, type Context, type Query } from "../platform"
import { body, instant, invalid, orderedRange, positiveRevision, practiceTimeZone, requiredText, uuid } from "./input"

export type AppointmentRow = {
  id: string
  patient: Patient
  clinicianId: string
  startsAt: Date
  endsAt: Date
  status: AppointmentStatus
  arrivedAt: Date | null
  encounterId: string | null
  revision: number
  updatedAt: Date
  updatedBy: string
  updatedByName: string
  walkIn: boolean
}

export const appointmentFields = `
  a.id, jsonb_build_object('id', p.id, 'firstName', p.first_name,
    'lastName', p.last_name, 'birthDate', p.birth_date::text) AS patient,
  a.clinician_id AS "clinicianId", a.starts_at AS "startsAt", a.ends_at AS "endsAt",
  a.status, a.arrived_at AS "arrivedAt", e.id AS "encounterId", a.revision,
  a.updated_at AS "updatedAt", a.updated_by AS "updatedBy", staff.name AS "updatedByName",
  (a.walk_in_request_id IS NOT NULL) AS "walkIn"
`

export const appointmentJoins = `
  FROM appointment a
  JOIN patient p ON p.practice_id = a.practice_id AND p.id = a.patient_id
  JOIN membership staff ON staff.practice_id = a.practice_id AND staff.user_id = a.updated_by
  LEFT JOIN encounter e ON e.practice_id = a.practice_id AND e.appointment_id = a.id
`

export function asAppointment(row: AppointmentRow): Appointment {
  return {
    id: row.id,
    patient: row.patient,
    clinicianId: row.clinicianId,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    status: row.status,
    arrivedAt: row.arrivedAt?.toISOString() ?? null,
    encounterId: row.encounterId,
    revision: row.revision,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
    updatedByName: row.updatedByName,
    walkIn: row.walkIn,
  }
}

export async function appointmentsOnDay(
  db: Query, practiceId: string, clinicianId: string | null, date: string,
): Promise<Appointment[]> {
  const { rows } = await db.query<AppointmentRow>(`
    SELECT ${appointmentFields} ${appointmentJoins}
    WHERE a.practice_id = $1 AND ($2::text IS NULL OR a.clinician_id = $2)
      AND tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(
        $3::date::timestamp AT TIME ZONE $4, ($3::date + 1)::timestamp AT TIME ZONE $4, '[)'
      )
    ORDER BY a.starts_at, a.id
  `, [practiceId, clinicianId, date, practiceTimeZone])
  return rows.map(asAppointment)
}

export async function getAppointment(db: Query, practiceId: string, id: string, lock = false) {
  // Take the lock before reading the joined encounter so waiters see a concurrent start.
  if (lock) {
    await one(db, "SELECT id FROM appointment WHERE practice_id = $1 AND id = $2 FOR UPDATE", [practiceId, id])
  }
  return asAppointment(await one<AppointmentRow>(db, `
    SELECT ${appointmentFields} ${appointmentJoins}
    WHERE a.practice_id = $1 AND a.id = $2
  `, [practiceId, id]))
}

export async function getEncounterAppointment(db: Query, practiceId: string, id: string, lock = false) {
  const { appointment_id } = await one<{ appointment_id: string }>(db, `
    SELECT e.appointment_id FROM encounter e
    JOIN appointment a ON a.practice_id = e.practice_id AND a.id = e.appointment_id
    WHERE e.practice_id = $1 AND e.id = $2
    ${lock ? "FOR UPDATE OF a" : ""}
  `, [practiceId, id])
  return getAppointment(db, practiceId, appointment_id)
}

export function requireAssignedClinician(actor: Actor, appointment: Appointment) {
  requireRole(actor, "clinician")
  if (appointment.clinicianId !== actor.userId) {
    throw new HttpError(403, "forbidden", "This appointment is assigned to another clinician.")
  }
}

export async function bookingClinician(db: Query, practiceId: string, clinicianId: string) {
  await one(db, `
    SELECT user_id FROM membership
    WHERE practice_id = $1 AND user_id = $2 AND revoked_at IS NULL AND 'clinician' = ANY(roles)
    FOR SHARE
  `, [practiceId, clinicianId])
}

export function invalidTransition(message: string): never {
  throw new HttpError(409, "invalid_transition", message)
}

export function staleRevision(): never {
  throw new HttpError(409, "stale_revision", "The record changed. Refresh it before trying again.")
}

async function recordAppointment(db: Query, actor: Actor, id: string, action: string) {
  await db.query(`
    INSERT INTO appointment_revision
      (practice_id, appointment_id, revision, clinician_id, starts_at, ends_at, status, updated_at, updated_by)
    SELECT practice_id, id, revision, clinician_id, starts_at, ends_at, status, updated_at, updated_by
    FROM appointment WHERE practice_id = $1 AND id = $2
  `, [actor.practiceId, id])
  await audit(db, actor, action, "appointment", id)
  return getAppointment(db, actor.practiceId, id)
}

export async function setAppointmentStatus(
  db: Query, actor: Actor, id: string, status: AppointmentStatus, action: string,
) {
  await db.query(`
    UPDATE appointment SET status = $3, revision = revision + 1, updated_at = clock_timestamp(), updated_by = $4
    WHERE practice_id = $1 AND id = $2
  `, [actor.practiceId, id, status, actor.userId])
  return recordAppointment(db, actor, id, action)
}

async function withAppointmentConflict<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write().catch((error: unknown) => {
      if (error instanceof DatabaseError && error.code === "40P01") return write()
      throw error
    })
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23P01") {
      throw new HttpError(409, "booking_conflict", "The clinician already has a booking in that time range.")
    }
    if (error instanceof DatabaseError && error.constraint === "appointment_one_active_arrival") {
      throw new HttpError(409, "already_checked_in", "This patient already has an active visit.")
    }
    if (error instanceof DatabaseError && error.constraint === "appointment_one_current_consultation") {
      throw new HttpError(409, "clinician_in_consultation", "End your current consultation before starting another.")
    }
    throw error
  }
}

function appointmentInput(input: Record<string, unknown>): AppointmentInput {
  const startsAt = instant(input.startsAt, "startsAt")
  const endsAt = instant(input.endsAt, "endsAt")
  orderedRange(startsAt, endsAt)
  return {
    patientId: uuid(input.patientId, "patientId"),
    clinicianId: requiredText(input.clinicianId, "clinicianId", 200),
    startsAt,
    endsAt,
  }
}

export async function createAppointment(request: Request, context: Context, walkIn = false): Promise<Appointment> {
  const { actor, db } = context
  requireRole(actor, "reception")
  const input = await body(request, "patientId", "clinicianId", "startsAt", "endsAt",
    ...(walkIn ? ["identityConfirmed", "requestId"] : []))
  const booking = appointmentInput(input)
  if (walkIn && input.identityConfirmed !== true) invalid("Confirm the patient's identity before check-in.")
  const requestId = walkIn ? requiredText(input.requestId, "requestId", 200) : null

  return withAppointmentConflict(() => transaction(db, async (tx) => {
    if (requestId) {
      // Serialise a repeated request before PostgreSQL checks the booked time range.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [JSON.stringify(["walk-in", actor.practiceId, requestId])])
      const { rows: [existing] } = await tx.query<AppointmentRow>(`
        SELECT ${appointmentFields} ${appointmentJoins}
        WHERE a.practice_id = $1 AND a.walk_in_request_id = $2
      `, [actor.practiceId, requestId])
      if (existing) {
        const appointment = asAppointment(existing)
        if (appointment.patient.id !== booking.patientId || appointment.clinicianId !== booking.clinicianId
          || appointment.startsAt !== booking.startsAt || appointment.endsAt !== booking.endsAt) {
          throw new HttpError(409, "request_conflict", "This walk-in request ID already belongs to a different booking.")
        }
        return appointment
      }
    }

    await one(tx, "SELECT id FROM patient WHERE practice_id = $1 AND id = $2", [actor.practiceId, booking.patientId])
    await bookingClinician(tx, actor.practiceId, booking.clinicianId)
    const { id } = await one<{ id: string }>(tx, `
      INSERT INTO appointment
        (practice_id, patient_id, clinician_id, starts_at, ends_at, updated_by, walk_in_request_id,
          status, arrived_at, arrived_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
        CASE WHEN $7::text IS NOT NULL THEN clock_timestamp() END, CASE WHEN $7::text IS NOT NULL THEN $6 END)
      RETURNING id
    `, [actor.practiceId, booking.patientId, booking.clinicianId, booking.startsAt, booking.endsAt,
      actor.userId, requestId, walkIn ? "arrived" : "booked"])
    return recordAppointment(tx, actor, id, walkIn ? "appointment.walk_in_checked_in" : "appointment.booked")
  }))
}

export async function updateAppointment(request: Request, context: Context, id: string): Promise<Appointment> {
  const { actor, db } = context
  requireRole(actor, "reception")
  const input = await body(request, "revision", "startsAt", "endsAt", "clinicianId", "status")
  const expectedRevision = positiveRevision(input.revision)
  if (Object.keys(input).length === 1) invalid("Send at least one appointment change.")
  const requestedStart = input.startsAt === undefined ? undefined : instant(input.startsAt, "startsAt")
  const requestedEnd = input.endsAt === undefined ? undefined : instant(input.endsAt, "endsAt")
  const requestedClinician = input.clinicianId === undefined
    ? undefined
    : requiredText(input.clinicianId, "clinicianId", 200)
  const requestedStatus = input.status
  if (requestedStatus !== undefined && requestedStatus !== "cancelled" && requestedStatus !== "no_show") {
    invalid("status must be cancelled or no_show.")
  }

  return withAppointmentConflict(() => transaction(db, async (tx) => {
    const appointment = await getAppointment(tx, actor.practiceId, id, true)
    if (appointment.revision !== expectedRevision) staleRevision()
    if (appointment.status !== "booked") invalidTransition("Only a booked appointment can be rescheduled or cancelled.")

    const startsAt = requestedStart ?? appointment.startsAt
    const endsAt = requestedEnd ?? appointment.endsAt
    const clinicianId = requestedClinician ?? appointment.clinicianId
    const status = requestedStatus ?? appointment.status
    orderedRange(startsAt, endsAt)
    if (clinicianId !== appointment.clinicianId || status === "booked") {
      await bookingClinician(tx, actor.practiceId, clinicianId)
    }
    if (startsAt === appointment.startsAt && endsAt === appointment.endsAt
      && clinicianId === appointment.clinicianId && status === appointment.status) return appointment

    await tx.query(`
      UPDATE appointment SET starts_at = $3, ends_at = $4, clinician_id = $5, status = $6,
        revision = revision + 1, updated_at = clock_timestamp(), updated_by = $7
      WHERE practice_id = $1 AND id = $2
    `, [actor.practiceId, id, startsAt, endsAt, clinicianId, status, actor.userId])
    const action = status === "booked" ? "appointment.rescheduled" : `appointment.${status}`
    return recordAppointment(tx, actor, id, action)
  }))
}

export async function checkIn(request: Request, context: Context, id: string): Promise<Appointment> {
  const { actor, db } = context
  requireRole(actor, "reception")
  const input = await body(request, "identityConfirmed")
  if (input.identityConfirmed !== true) invalid("Confirm the patient's identity before check-in.")

  return withAppointmentConflict(() => transaction(db, async (tx) => {
    const appointment = await getAppointment(tx, actor.practiceId, id, true)
    if (appointment.arrivedAt) return appointment
    if (appointment.status !== "booked") invalidTransition("Only a booked appointment can be checked in.")
    await tx.query(`
      UPDATE appointment SET status = 'arrived', arrived_at = clock_timestamp(), arrived_by = $3,
        revision = revision + 1, updated_at = clock_timestamp(), updated_by = $3
      WHERE practice_id = $1 AND id = $2
    `, [actor.practiceId, id, actor.userId])
    return recordAppointment(tx, actor, id, "appointment.checked_in")
  }))
}

export async function startOrEndConsultation(
  request: Request, context: Context, id: string, action: "start" | "end",
): Promise<Appointment> {
  const { actor, db } = context
  requireRole(actor, "clinician")
  await body(request)

  return withAppointmentConflict(() => transaction(db, async (tx) => {
    const appointment = await getAppointment(tx, actor.practiceId, id, true)
    requireAssignedClinician(actor, appointment)
    if (action === "start") {
      if (appointment.encounterId) return appointment
      if (appointment.status !== "arrived") invalidTransition("Check the patient in before starting the consultation.")
      const encounter = await one<{ id: string }>(tx, `
        INSERT INTO encounter (practice_id, appointment_id, patient_id, clinician_id)
        VALUES ($1, $2, $3, $4) RETURNING id
      `, [actor.practiceId, id, appointment.patient.id, actor.userId])
      await audit(tx, actor, "encounter.started", "encounter", encounter.id)
      return setAppointmentStatus(tx, actor, id, "in_consultation", "appointment.consultation_started")
    }

    if (appointment.status === "ready_for_checkout" || appointment.status === "closed") return appointment
    if (appointment.status !== "in_consultation" || !appointment.encounterId) {
      invalidTransition("Start the consultation before ending it.")
    }
    await tx.query("UPDATE encounter SET ended_at = clock_timestamp() WHERE practice_id = $1 AND id = $2",
      [actor.practiceId, appointment.encounterId])
    await audit(tx, actor, "encounter.ended", "encounter", appointment.encounterId)
    return setAppointmentStatus(tx, actor, id, "ready_for_checkout", "appointment.consultation_ended")
  }))
}

import type { Chart, FilingStatus, Note, Patient } from "../../shared/api"
import { consultationText, type Consultation } from "../../shared/consultation"
import { audit, type Context, HttpError, type Query, readJson, transaction } from "../platform"
import {
  auditDenial,
  hasClinicianPatientAccess,
  isoTimestamp,
  mapPgError,
  normalizeName,
  nullableIso,
  parseCivilDate,
  parseNonEmptyString,
  parseNullableRevision,
  parseOptionalString,
  parsePositiveInt,
  parsePositiveIntString,
  parseStringArray,
  parseUuid,
  requireRoleAudited,
} from "./common"
import { noteContentHash, parseConsultation } from "./consultation"
import {
  buildVerifiedChartExport,
  renderSignedNotePdf,
  renderSignedNoteText,
  type ChartExportDisclosureRow,
  type ChartExportNoteRow,
  type ChartExportReportRevisionRow,
} from "./export"
import { fetchPatientReports } from "./reports"

interface PatientRow {
  id: string
  first_name: string
  last_name: string
  birth_date: string
}

interface SummaryRow {
  conditions: string[]
  medicines: string[]
  allergy_status: "unknown" | "none" | "recorded"
  allergy_items: string[]
  summary_source: string | null
  verified_at: Date | string | null
  verified_by: string | null
}

interface NoteRow {
  id: string
  encounter_id: string
  text: string
  consultation: Consultation | null
  visit_date?: string | null
  revision: number
  status: "draft" | "signed"
  amendment_reason: string | null
  signed_at: Date | string | null
  signed_by_name: string | null
  filing_status: FilingStatus | null
}

function mapPatientRow(row: PatientRow): Patient {
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    birthDate: row.birth_date,
  }
}

function mapNoteRow(row: NoteRow): Note {
  return {
    id: row.id,
    encounterId: row.encounter_id,
    text: row.text,
    ...(row.consultation ? { consultation: row.consultation } : {}),
    ...(row.visit_date ? { visitDate: row.visit_date } : {}),
    revision: row.revision,
    status: row.status,
    amendmentReason: row.amendment_reason,
    signedAt: nullableIso(row.signed_at),
    signedBy: row.signed_by_name,
    filingStatus: row.filing_status,
  }
}

async function fetchPatientInPractice(
  db: Query,
  practiceId: string,
  patientId: string,
): Promise<PatientRow | null> {
  const res = await db.query<PatientRow>(
    `SELECT id, first_name, last_name, to_char(birth_date, 'YYYY-MM-DD') AS birth_date
       FROM patient
      WHERE practice_id = $1 AND id = $2`,
    [practiceId, patientId],
  )
  return res.rows[0] ?? null
}

async function buildChart(db: Query, practiceId: string, patientRow: PatientRow): Promise<Chart> {
  const summaryRes = await db.query<SummaryRow>(
    `SELECT conditions, medicines, allergy_status, allergy_items, summary_source, verified_at, verified_by
       FROM patient_clinical_summary
      WHERE practice_id = $1 AND patient_id = $2`,
    [practiceId, patientRow.id],
  )
  const notesRes = await db.query<NoteRow>(
    `SELECT n.id, n.encounter_id, n.text, n.consultation, n.revision, n.status, n.amendment_reason,
            n.signed_at, n.signed_by_name, n.filing_status,
            (a.starts_at AT TIME ZONE 'Africa/Johannesburg')::date::text AS visit_date
       FROM clinical_note_revision n
       JOIN encounter e ON e.practice_id = n.practice_id AND e.id = n.encounter_id
       LEFT JOIN appointment a ON a.practice_id = e.practice_id AND a.id = e.appointment_id
      WHERE n.practice_id = $1
        AND n.patient_id = $2
        AND n.status = 'signed'
      ORDER BY a.starts_at DESC NULLS LAST, n.signed_at DESC, n.revision DESC`,
    [practiceId, patientRow.id],
  )
  const reports = await fetchPatientReports(db, practiceId, patientRow.id)

  const summary = summaryRes.rows[0]
  return {
    patient: mapPatientRow(patientRow),
    conditions: summary?.conditions ?? [],
    medicines: summary?.medicines ?? [],
    allergies: {
      status: summary?.allergy_status ?? "unknown",
      items: summary?.allergy_items ?? [],
    },
    summarySource: summary?.summary_source ?? null,
    summaryVerifiedAt: nullableIso(summary?.verified_at),
    notes: notesRes.rows.map(mapNoteRow),
    reports,
  }
}

async function encounterIdentityConfirmed(db: Query, practiceId: string, encounterId: string, patientId: string) {
  const { rows } = await db.query<{ confirmed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM encounter_identity_confirmation
        WHERE practice_id = $1 AND encounter_id = $2 AND patient_id = $3
     ) AS confirmed`,
    [practiceId, encounterId, patientId],
  )
  return rows[0].confirmed
}

export async function confirmEncounterIdentity(
  request: Request,
  context: Context,
  rawEncounterId: string,
): Promise<Response> {
  const { actor, db } = context
  const encounterId = parseUuid(rawEncounterId, "encounterId")
  await requireRoleAudited(db, actor, "encounter", encounterId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const firstName = parseNonEmptyString(body.firstName, "firstName", 150)
  const lastName = parseNonEmptyString(body.lastName, "lastName", 150)
  const birthDate = parseCivilDate(body.birthDate, "birthDate")

  const encRes = await db.query<{
    id: string
    patient_id: string
    clinician_id: string
    first_name: string
    last_name: string
    birth_date: string
  }>(
    `SELECT e.id, e.patient_id, e.clinician_id,
            p.first_name, p.last_name, to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date
       FROM encounter e
       JOIN patient p
         ON p.practice_id = e.practice_id
        AND p.id = e.patient_id
      WHERE e.practice_id = $1 AND e.id = $2`,
    [actor.practiceId, encounterId],
  )
  const enc = encRes.rows[0]
  if (!enc) {
    await auditDenial(db, actor, "encounter", encounterId)
    throw new HttpError(404, "not_found", "The requested encounter is unavailable.")
  }
  if (enc.clinician_id !== actor.userId) {
    await auditDenial(db, actor, "encounter", encounterId)
    throw new HttpError(403, "forbidden", "Only the assigned clinician can confirm identity for this encounter.")
  }

  const matches =
    normalizeName(firstName) === normalizeName(enc.first_name) &&
    normalizeName(lastName) === normalizeName(enc.last_name) &&
    birthDate === enc.birth_date

  if (!matches) {
    await audit(db, actor, "encounter.identity_mismatch", "encounter", encounterId)
    throw new HttpError(409, "identity_mismatch", "Patient identifiers do not match the visible encounter chart.")
  }

  try {
    await transaction(db, async (tx) => {
      await tx.query(
        `INSERT INTO encounter_identity_confirmation (practice_id, encounter_id, patient_id, confirmed_by, confirmed_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (practice_id, encounter_id)
         DO UPDATE SET patient_id = EXCLUDED.patient_id,
                       confirmed_by = EXCLUDED.confirmed_by,
                       confirmed_at = now()`,
        [actor.practiceId, encounterId, enc.patient_id, actor.userId],
      )
      await audit(tx, actor, "encounter.identity_confirmed", "encounter", encounterId)
    })
  } catch (error) {
    mapPgError(error)
  }

  return Response.json({ confirmed: true })
}

export async function getPatientChart(context: Context, rawPatientId: string): Promise<Response> {
  const { actor, db } = context
  const patientId = parseUuid(rawPatientId, "patientId")
  await requireRoleAudited(db, actor, "patient_chart", patientId, "clinician")

  const patient = await fetchPatientInPractice(db, actor.practiceId, patientId)
  if (!patient) {
    await auditDenial(db, actor, "patient_chart", patientId)
    throw new HttpError(404, "not_found", "The requested patient chart is unavailable.")
  }

  const allowed = await hasClinicianPatientAccess(db, actor.practiceId, actor.userId, patientId)
  if (!allowed) {
    await auditDenial(db, actor, "patient_chart", patientId)
    throw new HttpError(403, "forbidden", "You do not have authorised clinical access to this patient chart.")
  }

  const chart = await buildChart(db, actor.practiceId, patient)
  await audit(db, actor, "chart.viewed", "patient", patientId)
  return Response.json(chart)
}

export async function previewAppointmentChart(context: Context, rawAppointmentId: string): Promise<Response> {
  const { actor, db } = context
  const id = parseUuid(rawAppointmentId, "appointmentId")
  await requireRoleAudited(db, actor, "appointment_chart", id, "clinician")
  const { rows: [patient] } = await db.query<PatientRow>(
    `SELECT p.id, p.first_name, p.last_name, to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date
     FROM appointment a
     JOIN patient p ON p.practice_id = a.practice_id AND p.id = a.patient_id
     WHERE a.practice_id = $1 AND a.id = $2 AND a.clinician_id = $3 AND a.status IN ('booked', 'arrived')`,
    [actor.practiceId, id, actor.userId],
  )
  if (!patient) {
    await auditDenial(db, actor, "appointment_chart", id)
    throw new HttpError(404, "not_found", "The patient file is unavailable for this appointment.")
  }
  const chart = await buildChart(db, actor.practiceId, patient)
  await audit(db, actor, "chart.previewed", "appointment", id)
  return Response.json(chart)
}

export async function updatePatientSummary(
  request: Request,
  context: Context,
  rawPatientId: string,
): Promise<Response> {
  const { actor, db } = context
  const patientId = parseUuid(rawPatientId, "patientId")
  await requireRoleAudited(db, actor, "patient_chart", patientId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const conditions = parseStringArray(body.conditions, "conditions", 100, 200)
  const medicines = parseStringArray(body.medicines, "medicines", 100, 200)
  const summarySource = parseNonEmptyString(body.summarySource, "summarySource", 300)

  if (!body.allergies || typeof body.allergies !== "object" || Array.isArray(body.allergies)) {
    throw new HttpError(400, "invalid_input", "allergies must be an object with status and items.")
  }
  const allergiesObj = body.allergies as Record<string, unknown>
  const allergyStatus = allergiesObj.status
  if (allergyStatus !== "unknown" && allergyStatus !== "none" && allergyStatus !== "recorded") {
    throw new HttpError(422, "invalid_allergies", "allergies.status must be unknown, none, or recorded.")
  }
  const allergyItems = parseStringArray(allergiesObj.items, "allergies.items", 100, 200)
  if (allergyStatus === "recorded" && allergyItems.length === 0) {
    throw new HttpError(422, "invalid_allergies", "Provide at least one allergy when status is recorded.")
  }
  if (allergyStatus !== "recorded" && allergyItems.length > 0) {
    throw new HttpError(422, "invalid_allergies", "Allergy items must be empty when status is unknown or none.")
  }

  const patient = await fetchPatientInPractice(db, actor.practiceId, patientId)
  if (!patient) {
    await auditDenial(db, actor, "patient_chart", patientId)
    throw new HttpError(404, "not_found", "The requested patient chart is unavailable.")
  }
  const allowed = await hasClinicianPatientAccess(db, actor.practiceId, actor.userId, patientId)
  if (!allowed) {
    await auditDenial(db, actor, "patient_chart", patientId)
    throw new HttpError(403, "forbidden", "You do not have authorised clinical access to this patient chart.")
  }

  try {
    const chart = await transaction(db, async (tx) => {
      await tx.query(
        `INSERT INTO patient_clinical_summary (
           practice_id, patient_id, conditions, medicines, allergy_status,
           allergy_items, summary_source, verified_by, verified_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())
         ON CONFLICT (practice_id, patient_id)
         DO UPDATE SET conditions = EXCLUDED.conditions,
                       medicines = EXCLUDED.medicines,
                       allergy_status = EXCLUDED.allergy_status,
                       allergy_items = EXCLUDED.allergy_items,
                       summary_source = EXCLUDED.summary_source,
                       verified_by = EXCLUDED.verified_by,
                       verified_at = now(),
                       updated_at = now()`,
        [
          actor.practiceId,
          patientId,
          conditions,
          medicines,
          allergyStatus,
          allergyItems,
          summarySource,
          actor.userId,
        ],
      )
      await audit(tx, actor, "chart.summary_updated", "patient", patientId)
      return buildChart(tx, actor.practiceId, patient)
    })

    return Response.json(chart)
  } catch (error) {
    mapPgError(error)
  }
}

export async function getEncounterNote(context: Context, rawEncounterId: string): Promise<Response> {
  const { actor, db } = context
  const encounterId = parseUuid(rawEncounterId, "encounterId")
  await requireRoleAudited(db, actor, "encounter_note", encounterId, "clinician")

  const encRes = await db.query<{ id: string; patient_id: string; clinician_id: string }>(
    `SELECT id, patient_id, clinician_id
       FROM encounter
      WHERE practice_id = $1 AND id = $2`,
    [actor.practiceId, encounterId],
  )
  const enc = encRes.rows[0]
  if (!enc) {
    await auditDenial(db, actor, "encounter_note", encounterId)
    throw new HttpError(404, "not_found", "The requested encounter is unavailable.")
  }
  if (enc.clinician_id !== actor.userId) {
    await auditDenial(db, actor, "encounter_note", encounterId)
    throw new HttpError(403, "forbidden", "Only the assigned clinician can open drafts for this encounter.")
  }

  const [identityConfirmed, noteRes] = await Promise.all([
    encounterIdentityConfirmed(db, actor.practiceId, encounterId, enc.patient_id),
    db.query<NoteRow>(
      `SELECT id, encounter_id, text, consultation, revision, status, amendment_reason,
              signed_at, signed_by_name, filing_status
         FROM clinical_note_revision
        WHERE practice_id = $1 AND encounter_id = $2
        ORDER BY revision DESC
        LIMIT 1`,
      [actor.practiceId, encounterId],
    ),
  ])

  return Response.json({
    note: noteRes.rows[0] ? mapNoteRow(noteRes.rows[0]) : null,
    identityConfirmed,
  })
}

export async function saveEncounterNote(
  request: Request,
  context: Context,
  rawEncounterId: string,
): Promise<Response> {
  const { actor, db } = context
  const encounterId = parseUuid(rawEncounterId, "encounterId")
  await requireRoleAudited(db, actor, "encounter_note", encounterId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const expectedRevision = parseNullableRevision(body.revision, "revision")
  if (body.consultation !== undefined && body.text !== undefined) {
    throw new HttpError(422, "invalid_input", "Send structured consultation fields or note text.")
  }
  const consultation = body.consultation === undefined ? null : parseConsultation(body.consultation)
  const text = parseNonEmptyString(consultation ? consultationText(consultation) : body.text, "note", 100_000)
  const amendmentReason = parseOptionalString(body.amendmentReason, "amendmentReason", 1000)

  let auditOutsideAction: string | null = null
  try {
    const note = await transaction(db, async (tx) => {
      const encRes = await tx.query<{ id: string; patient_id: string; clinician_id: string }>(
        `SELECT id, patient_id, clinician_id
           FROM encounter
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, encounterId],
      )
      const enc = encRes.rows[0]
      if (!enc) {
        auditOutsideAction = "access.denied"
        throw new HttpError(404, "not_found", "The requested encounter is unavailable.")
      }
      if (enc.clinician_id !== actor.userId) {
        auditOutsideAction = "access.denied"
        throw new HttpError(403, "forbidden", "Only the assigned clinician can edit this encounter note.")
      }
      if (!await encounterIdentityConfirmed(tx, actor.practiceId, encounterId, enc.patient_id)) {
        auditOutsideAction = "note.save_blocked_identity"
        throw new HttpError(409, "identity_not_confirmed", "Confirm patient identity before recording consultation findings.")
      }

      const latestRes = await tx.query<NoteRow>(
        `SELECT id, encounter_id, text, consultation, revision, status, amendment_reason,
                signed_at, signed_by_name, filing_status
           FROM clinical_note_revision
          WHERE practice_id = $1 AND encounter_id = $2
          ORDER BY revision DESC
          LIMIT 1`,
        [actor.practiceId, encounterId],
      )
      const latest = latestRes.rows[0] ?? null
      if (!latest?.consultation && consultation && consultation.kind !== (actor.profession === "dentist" ? "dental" : "medical")) {
        throw new HttpError(422, "invalid_consultation_kind", "Open the consultation template for your profession.")
      }

      if (!latest) {
        if (expectedRevision !== null) {
          throw new HttpError(409, "stale_revision", "No note exists yet. Send null revision to create revision 1.")
        }
        const inserted = await tx.query<NoteRow>(
          `INSERT INTO clinical_note_revision (
             practice_id, encounter_id, patient_id, revision, text, consultation, status, updated_by
           ) VALUES ($1, $2, $3, 1, $4, $5, 'draft', $6)
           RETURNING id, encounter_id, text, consultation, revision, status, amendment_reason,
                     signed_at, signed_by_name, filing_status`,
          [actor.practiceId, encounterId, enc.patient_id, text, consultation, actor.userId],
        )
        await audit(tx, actor, "note.draft_saved", "note", `${encounterId}:rev1`)
        return mapNoteRow(inserted.rows[0])
      }

      if (expectedRevision !== latest.revision) {
        throw new HttpError(
          409,
          "stale_revision",
          "The note changed after you loaded it. Reload the latest revision before saving.",
        )
      }
      if (latest.consultation && consultation?.kind !== latest.consultation.kind) {
        throw new HttpError(409, "consultation_format_changed", "Reopen this note to edit its structured consultation fields.")
      }

      if (latest.status === "draft") {
        const nextRevision = latest.revision + 1
        const nextReason = amendmentReason ?? latest.amendment_reason
        const updated = await tx.query<NoteRow>(
          `UPDATE clinical_note_revision
              SET revision = $3,
                  text = $4,
                  consultation = $5,
                  amendment_reason = $6,
                  updated_by = $7,
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2 AND status = 'draft'
            RETURNING id, encounter_id, text, consultation, revision, status, amendment_reason,
                      signed_at, signed_by_name, filing_status`,
          [actor.practiceId, latest.id, nextRevision, text, consultation, nextReason, actor.userId],
        )
        await audit(tx, actor, "note.draft_saved", "note", `${encounterId}:rev${nextRevision}`)
        return mapNoteRow(updated.rows[0])
      }

      // Latest is signed: preserve signed row untouched and create an amendment draft.
      if (!amendmentReason) {
        throw new HttpError(
          422,
          "amendment_reason_required",
          "An amendment reason is required to revise a signed note.",
        )
      }
      const nextRevision = latest.revision + 1
      const inserted = await tx.query<NoteRow>(
        `INSERT INTO clinical_note_revision (
           practice_id, encounter_id, patient_id, revision, text, consultation, status,
           amendment_reason, updated_by
         ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8)
         RETURNING id, encounter_id, text, consultation, revision, status, amendment_reason,
                   signed_at, signed_by_name, filing_status`,
        [actor.practiceId, encounterId, enc.patient_id, nextRevision, text, consultation, amendmentReason, actor.userId],
      )
      await audit(tx, actor, "note.amendment_created", "note", `${encounterId}:rev${nextRevision}`)
      return mapNoteRow(inserted.rows[0])
    })

    return Response.json(note)
  } catch (error) {
    if (auditOutsideAction) {
      await audit(db, actor, auditOutsideAction, "encounter_note", encounterId)
    }
    mapPgError(error)
  }
}

export async function signEncounterNote(
  request: Request,
  context: Context,
  rawEncounterId: string,
): Promise<Response> {
  const { actor, db } = context
  const encounterId = parseUuid(rawEncounterId, "encounterId")
  await requireRoleAudited(db, actor, "encounter_note", encounterId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const revision = parsePositiveInt(body.revision, "revision")

  let auditOutsideAction: string | null = null
  try {
    const note = await transaction(db, async (tx) => {
      const encRes = await tx.query<{ id: string; patient_id: string; clinician_id: string }>(
        `SELECT id, patient_id, clinician_id
           FROM encounter
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, encounterId],
      )
      const enc = encRes.rows[0]
      if (!enc) {
        auditOutsideAction = "access.denied"
        throw new HttpError(404, "not_found", "The requested encounter is unavailable.")
      }
      if (enc.clinician_id !== actor.userId) {
        auditOutsideAction = "access.denied"
        throw new HttpError(403, "forbidden", "Only the assigned clinician can sign this encounter note.")
      }

      if (!await encounterIdentityConfirmed(tx, actor.practiceId, encounterId, enc.patient_id)) {
        auditOutsideAction = "note.sign_blocked_identity"
        throw new HttpError(
          409,
          "identity_not_confirmed",
          "Confirm patient identity against the chart before signing.",
        )
      }

      const latestRes = await tx.query<NoteRow>(
        `SELECT id, encounter_id, text, consultation, revision, status, amendment_reason,
                signed_at, signed_by_name, filing_status
           FROM clinical_note_revision
          WHERE practice_id = $1 AND encounter_id = $2
          ORDER BY revision DESC
          LIMIT 1`,
        [actor.practiceId, encounterId],
      )
      const latest = latestRes.rows[0]
      if (!latest) {
        throw new HttpError(404, "not_found", "Save a note draft before signing.")
      }
      if (latest.revision !== revision) {
        auditOutsideAction = "note.sign_stale_revision"
        throw new HttpError(
          409,
          "stale_revision",
          "The note changed after you loaded it. Review the latest revision before signing.",
        )
      }
      if (latest.status === "signed") {
        throw new HttpError(409, "already_signed", "This note revision is already signed.")
      }
      if (latest.text.trim().length === 0) {
        throw new HttpError(422, "empty_note", "Cannot sign an empty note.")
      }

      if (latest.consultation && consultationText(latest.consultation) !== latest.text) {
        throw new HttpError(409, "consultation_changed", "Save the consultation draft again before signing.")
      }
      const contentSha256 = noteContentHash(latest.text, latest.consultation)
      const updated = await tx.query<NoteRow>(
        `UPDATE clinical_note_revision
            SET status = 'signed',
                content_sha256 = $3,
                signed_at = now(),
                signed_by_id = $4,
                signed_by_name = $5,
                filing_status = 'pending',
                updated_by = $4,
                updated_at = now()
          WHERE practice_id = $1 AND id = $2 AND status = 'draft'
          RETURNING id, encounter_id, text, consultation, revision, status, amendment_reason,
                    signed_at, signed_by_name, filing_status`,
        [actor.practiceId, latest.id, contentSha256, actor.userId, actor.name],
      )
      await audit(tx, actor, "note.signed", "note", `${encounterId}:rev${revision}`)
      return mapNoteRow(updated.rows[0])
    })

    return Response.json(note)
  } catch (error) {
    if (auditOutsideAction) {
      await audit(db, actor, auditOutsideAction, "note", `${encounterId}:rev${revision}`)
    }
    mapPgError(error)
  }
}

export async function updateNoteFiling(
  request: Request,
  context: Context,
  rawEncounterId: string,
): Promise<Response> {
  const { actor, db } = context
  const encounterId = parseUuid(rawEncounterId, "encounterId")
  await requireRoleAudited(db, actor, "encounter_note", encounterId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const revision = parsePositiveInt(body.revision, "revision")
  const status = body.status
  if (status !== "failed" && status !== "confirmed") {
    throw new HttpError(422, "invalid_input", "status must be failed or confirmed.")
  }
  const reason = parseOptionalString(body.reason, "reason", 500)

  let denied = false
  try {
    const note = await transaction(db, async (tx) => {
      const encRes = await tx.query<{ id: string; patient_id: string; clinician_id: string }>(
        `SELECT id, patient_id, clinician_id
           FROM encounter
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, encounterId],
      )
      const enc = encRes.rows[0]
      if (!enc) {
        denied = true
        throw new HttpError(404, "not_found", "The requested encounter is unavailable.")
      }
      const allowed =
        enc.clinician_id === actor.userId ||
        (await hasClinicianPatientAccess(tx, actor.practiceId, actor.userId, enc.patient_id))
      if (!allowed) {
        denied = true
        throw new HttpError(403, "forbidden", "You are not authorised to update filing for this note.")
      }

      const revRes = await tx.query<NoteRow>(
        `SELECT id, encounter_id, text, consultation, revision, status, amendment_reason,
                signed_at, signed_by_name, filing_status
           FROM clinical_note_revision
          WHERE practice_id = $1 AND encounter_id = $2 AND revision = $3
          FOR UPDATE`,
        [actor.practiceId, encounterId, revision],
      )
      const rev = revRes.rows[0]
      if (!rev) {
        throw new HttpError(404, "not_found", "The requested note revision was not found.")
      }
      if (rev.status !== "signed") {
        throw new HttpError(409, "invalid_transition", "Only a signed note revision can be filed.")
      }

      await tx.query(
        `INSERT INTO clinical_note_filing_event (practice_id, note_revision_id, status, reason, recorded_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [actor.practiceId, rev.id, status, reason, actor.userId],
      )

      // Update filing projection only; signed note text, signature and hash remain untouched.
      const updated = await tx.query<NoteRow>(
        `UPDATE clinical_note_revision
            SET filing_status = $3,
                filing_reason = $4,
                filing_updated_by = $5,
                filing_updated_at = now()
          WHERE practice_id = $1 AND id = $2 AND status = 'signed'
          RETURNING id, encounter_id, text, consultation, revision, status, amendment_reason,
                    signed_at, signed_by_name, filing_status`,
        [actor.practiceId, rev.id, status, reason, actor.userId],
      )

      await audit(tx, actor, `note.filing_${status}`, "note", `${encounterId}:rev${revision}`)
      return mapNoteRow(updated.rows[0])
    })

    return Response.json(note)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "encounter_note", encounterId)
    }
    mapPgError(error)
  }
}

export async function exportEncounterNote(
  request: Request,
  context: Context,
  rawEncounterId: string,
): Promise<Response> {
  const { actor, db } = context
  const encounterId = parseUuid(rawEncounterId, "encounterId")
  await requireRoleAudited(db, actor, "note_export", encounterId, "clinician")

  const url = new URL(request.url)
  const revision = parsePositiveIntString(url.searchParams.get("revision"), "revision")
  const format = url.searchParams.get("format")
  if (format !== "pdf" && format !== "text") {
    throw new HttpError(400, "invalid_format", "format must be pdf or text.")
  }

  const res = await db.query<{
    id: string
    encounter_id: string
    patient_id: string
    revision: number
    text: string
    consultation: Consultation | null
    status: "draft" | "signed"
    amendment_reason: string | null
    content_sha256: string | null
    signed_at: Date | string | null
    signed_by_name: string | null
    filing_status: FilingStatus | null
    first_name: string
    last_name: string
    birth_date: string
    clinician_id: string
  }>(
    `SELECT n.id, n.encounter_id, n.patient_id, n.revision, n.text, n.consultation, n.status,
            n.amendment_reason, n.content_sha256, n.signed_at, n.signed_by_name, n.filing_status,
            p.first_name, p.last_name, to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date,
            e.clinician_id
       FROM clinical_note_revision n
       JOIN encounter e ON e.practice_id = n.practice_id AND e.id = n.encounter_id
       JOIN patient p ON p.practice_id = n.practice_id AND p.id = n.patient_id
      WHERE n.practice_id = $1 AND n.encounter_id = $2 AND n.revision = $3`,
    [actor.practiceId, encounterId, revision],
  )
  const row = res.rows[0]
  if (!row) {
    await auditDenial(db, actor, "note_export", `${encounterId}:rev${revision}`)
    throw new HttpError(404, "not_found", "The requested note revision is unavailable.")
  }

  const allowed =
    row.clinician_id === actor.userId ||
    (await hasClinicianPatientAccess(db, actor.practiceId, actor.userId, row.patient_id))
  if (!allowed) {
    await auditDenial(db, actor, "note_export", `${encounterId}:rev${revision}`)
    throw new HttpError(403, "forbidden", "You are not authorised to export this note.")
  }

  if (row.status !== "signed" || !row.signed_at || !row.signed_by_name || !row.content_sha256 || !row.filing_status) {
    await auditDenial(db, actor, "note_export", `${encounterId}:rev${revision}`)
    throw new HttpError(409, "unsigned_note", "Only signed note revisions can be exported.")
  }

  if (noteContentHash(row.text, row.consultation) !== row.content_sha256) {
    throw new HttpError(500, "integrity_error", "Signed note integrity verification failed.")
  }

  const exportData = {
    practiceId: actor.practiceId,
    practiceName: actor.practiceName,
    patient: {
      id: row.patient_id,
      firstName: row.first_name,
      lastName: row.last_name,
      birthDate: row.birth_date,
    },
    noteId: row.id,
    encounterId: row.encounter_id,
    revision: row.revision,
    text: row.text,
    amendmentReason: row.amendment_reason,
    signedAt: isoTimestamp(row.signed_at),
    signedBy: row.signed_by_name,
    filingStatus: row.filing_status,
    contentSha256: row.content_sha256,
    contentHashFormat: row.consultation ? "consultation-v1" as const : undefined,
  }

  await audit(db, actor, "note.exported", "note", `${encounterId}:rev${revision}:${format}`)

  if (format === "text") {
    const body = renderSignedNoteText(exportData)
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="note-${encounterId}-rev${revision}.txt"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    })
  }

  const pdfBytes = await renderSignedNotePdf(exportData)
  return new Response(new Uint8Array(pdfBytes), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="note-${encounterId}-rev${revision}.pdf"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  })
}

export async function exportPatientChart(context: Context, rawPatientId: string): Promise<Response> {
  const { actor, db } = context
  const patientId = parseUuid(rawPatientId, "patientId")
  await requireRoleAudited(db, actor, "chart_export", patientId, "clinician")

  const patient = await fetchPatientInPractice(db, actor.practiceId, patientId)
  if (!patient) {
    await auditDenial(db, actor, "chart_export", patientId)
    throw new HttpError(404, "not_found", "The requested patient chart is unavailable.")
  }
  const allowed = await hasClinicianPatientAccess(db, actor.practiceId, actor.userId, patientId)
  if (!allowed) {
    await auditDenial(db, actor, "chart_export", patientId)
    throw new HttpError(403, "forbidden", "You are not authorised to export this patient chart.")
  }

  const [summaryRes, notesRes, reportRevRes, disclosureRes] = await Promise.all([
    db.query<SummaryRow>(
      `SELECT conditions, medicines, allergy_status, allergy_items, summary_source, verified_at, verified_by
         FROM patient_clinical_summary
        WHERE practice_id = $1 AND patient_id = $2`,
      [actor.practiceId, patientId],
    ),
    db.query<{
      id: string
      encounter_id: string
      revision: number
      text: string
      consultation: Consultation | null
      amendment_reason: string | null
      signed_at: Date | string
      signed_by_name: string
      signed_by_id: string
      filing_status: FilingStatus
      filing_updated_at: Date | string | null
      content_sha256: string
    }>(
      `SELECT id, encounter_id, revision, text, consultation, amendment_reason, signed_at,
              signed_by_name, signed_by_id, filing_status, filing_updated_at, content_sha256
         FROM clinical_note_revision
        WHERE practice_id = $1 AND patient_id = $2 AND status = 'signed'
        ORDER BY signed_at ASC, revision ASC`,
      [actor.practiceId, patientId],
    ),
    db.query<{
      report_id: string
      encounter_id: string | null
      revision: number
      title: string
      source: string
      report_date: string
      study_reference: string | null
      site_url: string | null
      critical: boolean
      storage_key: string
      mime_type: string
      size_bytes: number
      sha256: string
      uploaded_by: string
      uploaded_at: Date | string
      action: string | null
      reviewed_by: string | null
      reviewed_at: Date | string | null
      follow_up: string | null
      follow_up_due_at: Date | string | null
      follow_up_completed_at: Date | string | null
    }>(
      `SELECT rev.report_id, r.encounter_id, rev.revision, rev.title, rev.source,
              to_char(rev.report_date, 'YYYY-MM-DD') AS report_date,
              rev.study_reference, rev.site_url, rev.critical, rev.storage_key,
              rev.mime_type, rev.size_bytes, rev.sha256, rev.uploaded_by, rev.uploaded_at,
              rev.action, rev.reviewed_by, rev.reviewed_at, rev.follow_up,
              rev.follow_up_due_at, rev.follow_up_completed_at
         FROM clinical_report_revision rev
         JOIN clinical_report r
           ON r.practice_id = rev.practice_id
          AND r.id = rev.report_id
        WHERE rev.practice_id = $1 AND r.patient_id = $2
        ORDER BY rev.report_date ASC, rev.report_id ASC, rev.revision ASC`,
      [actor.practiceId, patientId],
    ),
    db.query<{
      request_id: string
      reference: string
      title: string
      category: string
      recipient: string
      state: string
      revision: number
      authority: string | null
      approved_at: Date | string
      approved_by: string
      approval_sha256: string
      report_id: string | null
      report_revision: number | null
      receipt_reference: string | null
      decision: string | null
    }>(
      `SELECT sr.id AS request_id, sr.reference, sr.title, sr.category, srr.recipient,
              sr.state, srr.revision, srr.authority, srr.approved_at, srr.approved_by,
              srr.approval_sha256, srr.report_id, srr.report_revision,
              sr.receipt_reference, sr.decision
         FROM scheme_response_revision srr
         JOIN scheme_request sr
           ON sr.practice_id = srr.practice_id
          AND sr.id = srr.request_id
        WHERE srr.practice_id = $1
          AND sr.patient_id = $2
          AND srr.approved_at IS NOT NULL
        ORDER BY srr.approved_at ASC, srr.revision ASC`,
      [actor.practiceId, patientId],
    ),
  ])

  const summary = summaryRes.rows[0]
  const signedNotes: ChartExportNoteRow[] = notesRes.rows.map((row) => ({
    id: row.id,
    encounterId: row.encounter_id,
    revision: row.revision,
    text: row.text,
    consultation: row.consultation,
    amendmentReason: row.amendment_reason,
    signedAt: isoTimestamp(row.signed_at),
    signedBy: row.signed_by_name,
    signedById: row.signed_by_id,
    filingStatus: row.filing_status,
    filingUpdatedAt: nullableIso(row.filing_updated_at),
    contentSha256: row.content_sha256,
  }))

  const reportRevisions: ChartExportReportRevisionRow[] = reportRevRes.rows.map((row) => ({
    reportId: row.report_id,
    encounterId: row.encounter_id,
    revision: row.revision,
    title: row.title,
    source: row.source,
    reportDate: row.report_date,
    studyReference: row.study_reference,
    siteUrl: row.site_url,
    critical: row.critical,
    storageKey: row.storage_key,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    uploadedBy: row.uploaded_by,
    uploadedAt: isoTimestamp(row.uploaded_at),
    action: row.action,
    reviewedBy: row.reviewed_by,
    reviewedAt: nullableIso(row.reviewed_at),
    followUp: row.follow_up,
    followUpDueAt: nullableIso(row.follow_up_due_at),
    followUpCompletedAt: nullableIso(row.follow_up_completed_at),
  }))

  const disclosures: ChartExportDisclosureRow[] = disclosureRes.rows.map((row) => ({
    requestId: row.request_id,
    reference: row.reference,
    title: row.title,
    category: row.category,
    recipient: row.recipient,
    state: row.state,
    revision: row.revision,
    authority: row.authority,
    approvedAt: isoTimestamp(row.approved_at),
    approvedBy: row.approved_by,
    approvalSha256: row.approval_sha256,
    reportId: row.report_id,
    reportRevision: row.report_revision,
    receiptReference: row.receipt_reference,
    decision: row.decision,
  }))

  const exportDoc = await buildVerifiedChartExport(
    {
      exportedAt: new Date().toISOString(),
      exportedBy: { userId: actor.userId, name: actor.name },
      practice: { id: actor.practiceId, name: actor.practiceName },
      patient: mapPatientRow(patient),
      clinicalSummary: {
        conditions: summary?.conditions ?? [],
        medicines: summary?.medicines ?? [],
        allergies: {
          status: summary?.allergy_status ?? "unknown",
          items: summary?.allergy_items ?? [],
        },
        summarySource: summary?.summary_source ?? null,
        summaryVerifiedAt: nullableIso(summary?.verified_at),
        verifiedBy: summary?.verified_by ?? null,
      },
      signedNotes,
      reportRevisions,
      disclosures,
    },
    context.reports,
  )

  await audit(db, actor, "chart.exported", "patient", patientId)

  return new Response(JSON.stringify(exportDoc, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="chart-${patientId}.json"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  })
}

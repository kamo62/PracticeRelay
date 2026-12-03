import { createHash } from "node:crypto"
import type { Actor, Clinician, Day, Patient } from "../../shared/api"
import { audit, HttpError, one, requireRole, transaction, type Context, type Query } from "../platform"
import { appointmentsOnDay, bookingClinician } from "./appointments"
import { body, civilDate, instant, invalid, orderedRange, practiceTimeZone, requiredText } from "./input"

type ScheduleRow = Clinician & { beginsAt: Date | null; endsAt: Date | null }

function clinicianScope(actor: Actor) {
  return actor.roles.some((role) => role === "reception" || role === "billing" || role === "manager")
    ? null
    : actor.userId
}

async function dayView(db: Query, actor: Actor, date: string): Promise<Day> {
  const clinicianId = clinicianScope(actor)
  const { rows } = await db.query<ScheduleRow>(`
    SELECT m.user_id AS id, m.name, COALESCE(m.profession, 'doctor') AS profession,
      COALESCE(a.begins_at, CASE WHEN EXTRACT(ISODOW FROM $2::date) < 6
        THEN ($2::date + TIME '08:00') AT TIME ZONE $4 END) AS "beginsAt",
      COALESCE(a.ends_at, CASE WHEN EXTRACT(ISODOW FROM $2::date) < 6
        THEN ($2::date + TIME '17:00') AT TIME ZONE $4 END) AS "endsAt"
    FROM membership m
    LEFT JOIN clinician_availability a
      ON a.practice_id = m.practice_id AND a.clinician_id = m.user_id AND a.day = $2::date
    WHERE m.practice_id = $1 AND m.revoked_at IS NULL AND 'clinician' = ANY(m.roles)
      AND ($3::text IS NULL OR m.user_id = $3)
    ORDER BY m.name, m.user_id
  `, [actor.practiceId, date, clinicianId, practiceTimeZone])

  return {
    date,
    clinicians: rows.map(({ id, name, profession }) => ({ id, name, profession })),
    availability: rows.flatMap(({ id, beginsAt, endsAt }) => beginsAt && endsAt
      ? [{ clinicianId: id, beginsAt: beginsAt.toISOString(), endsAt: endsAt.toISOString() }]
      : []),
    appointments: await appointmentsOnDay(db, actor.practiceId, clinicianId, date),
  }
}

export async function getDay(request: Request, context: Context, dateParam: string | null): Promise<Response> {
  const { actor, db } = context
  requireRole(actor, "reception", "clinician", "billing", "manager")
  const date = civilDate(dateParam, "date")
  const day = await dayView(db, actor, date)
  const payload = JSON.stringify(day)
  const key = JSON.stringify([actor.practiceId, actor.userId, [...actor.roles].sort(), date])
  const etag = `"${createHash("sha256").update(key).update(payload).digest("hex")}"`
  const headers = { ETag: etag, "Cache-Control": "private, no-cache" }
  const matches = request.headers.get("If-None-Match")?.split(",").some((value) => {
    const candidate = value.trim()
    return candidate === "*" || candidate.replace(/^W\//, "") === etag
  })
  if (matches) return new Response(null, { status: 304, headers })
  return new Response(payload, { headers: { ...headers, "Content-Type": "application/json" } })
}

export async function putAvailability(request: Request, context: Context): Promise<Day> {
  const { actor, db } = context
  requireRole(actor, "manager")
  const input = await body(request, "date", "clinicianId", "beginsAt", "endsAt")
  const date = civilDate(input.date, "date")
  const clinicianId = requiredText(input.clinicianId, "clinicianId", 200)
  const beginsAt = instant(input.beginsAt, "beginsAt")
  const endsAt = instant(input.endsAt, "endsAt")
  orderedRange(beginsAt, endsAt)

  return transaction(db, async (tx) => {
    await bookingClinician(tx, actor.practiceId, clinicianId)
    const { within_day } = await one<{ within_day: boolean }>(tx, `
      SELECT $2::timestamptz >= $1::date::timestamp AT TIME ZONE $4
        AND $3::timestamptz <= ($1::date + 1)::timestamp AT TIME ZONE $4 AS within_day
    `, [date, beginsAt, endsAt, practiceTimeZone])
    if (!within_day) invalid("Availability must fall within the selected Johannesburg day.")

    const { rowCount } = await tx.query(`
      INSERT INTO clinician_availability (practice_id, clinician_id, day, begins_at, ends_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (practice_id, clinician_id, day) DO UPDATE
        SET begins_at = EXCLUDED.begins_at, ends_at = EXCLUDED.ends_at
      WHERE (clinician_availability.begins_at, clinician_availability.ends_at)
        IS DISTINCT FROM (EXCLUDED.begins_at, EXCLUDED.ends_at)
    `, [actor.practiceId, clinicianId, date, beginsAt, endsAt])
    if (rowCount) await audit(tx, actor, "availability.updated", "availability", `${clinicianId}/${date}`)
    return dayView(tx, actor, date)
  })
}

export async function getPatients(context: Context, queryParam: string | null): Promise<{ patients: Patient[] }> {
  const { actor, db } = context
  requireRole(actor, "reception", "billing", "clinician", "manager", "intake", "sender")
  const query = queryParam?.trim().replace(/\s+/g, " ") ?? ""
  if (query.length > 160 || query.includes("\0")) invalid("Search text must be at most 160 characters.")
  const assignedOnly = actor.roles.every((role) => role === "clinician") ? actor.userId : null
  if (!query && actor.roles.every((role) => role === "intake" || role === "sender")) return { patients: [] }
  const { rows } = await db.query<Patient>(`
    SELECT p.id, p.first_name AS "firstName", p.last_name AS "lastName", p.birth_date::text AS "birthDate"
    FROM patient p
    WHERE p.practice_id = $1 AND (
      $3::text IS NULL OR EXISTS (
        SELECT 1 FROM appointment a
        WHERE a.practice_id = p.practice_id AND a.patient_id = p.id AND a.clinician_id = $3
          AND a.status NOT IN ('cancelled', 'no_show')
      )
    )
    AND (
      $2 = '' OR strpos(lower(p.first_name || ' ' || p.last_name), lower($2)) > 0
      OR strpos(lower(p.last_name || ' ' || p.first_name), lower($2)) > 0
      OR p.birth_date::text = $2 OR p.id::text = lower($2)
    )
    ORDER BY p.last_name, p.first_name, p.birth_date, p.id LIMIT 25
  `, [actor.practiceId, query, assignedOnly])
  return { patients: rows }
}

export async function getClinicians({ actor, db }: Context): Promise<{ clinicians: Clinician[] }> {
  const { rows } = await db.query<Clinician>(`
    SELECT user_id AS id, name, COALESCE(profession, 'doctor') AS profession FROM membership
    WHERE practice_id = $1 AND revoked_at IS NULL AND 'clinician' = ANY(roles)
    ORDER BY name, user_id
  `, [actor.practiceId])
  return { clinicians: rows }
}

export async function createPatient(request: Request, context: Context): Promise<Patient> {
  const { actor, db } = context
  requireRole(actor, "reception")
  const input = await body(request, "firstName", "lastName", "birthDate", "confirmDistinct")
  const firstName = requiredText(input.firstName, "firstName", 100).replace(/\s+/g, " ")
  const lastName = requiredText(input.lastName, "lastName", 100).replace(/\s+/g, " ")
  const birthDate = civilDate(input.birthDate, "birthDate")
  if (input.confirmDistinct !== undefined && typeof input.confirmDistinct !== "boolean") {
    invalid("confirmDistinct must be a boolean.")
  }

  return transaction(db, async (tx) => {
    // Case-insensitive duplicate screening and creation share the same lock.
    await tx.query(`
      SELECT pg_advisory_xact_lock(hashtextextended(
        jsonb_build_array('patient', $1::uuid, lower($2::text))::text, 0
      ))
    `, [actor.practiceId, lastName])
    const { rows: candidates } = await tx.query<Patient>(`
      SELECT id, first_name AS "firstName", last_name AS "lastName", birth_date::text AS "birthDate"
      FROM patient WHERE practice_id = $1 AND lower(last_name) = lower($3)
        AND lower(first_name) = lower($2)
      ORDER BY (birth_date = $4) DESC, id
      LIMIT 10
    `, [actor.practiceId, firstName, lastName, birthDate])
    if (candidates.length && input.confirmDistinct !== true) {
      throw new HttpError(409, "potential_duplicate", "Review possible matches before creating a separate record.", { candidates })
    }

    const patient = await one<Patient>(tx, `
      INSERT INTO patient (practice_id, first_name, last_name, birth_date) VALUES ($1, $2, $3, $4)
      RETURNING id, first_name AS "firstName", last_name AS "lastName", birth_date::text AS "birthDate"
    `, [actor.practiceId, firstName, lastName, birthDate])
    await audit(tx, actor, candidates.length ? "patient.registered_distinct" : "patient.registered", "patient", patient.id)
    return patient
  })
}

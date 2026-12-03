import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { Pool } from "pg"
import { handleOperations } from "../server/operations"
import { HttpError, type Context, type ReportStorage } from "../server/platform"
import type { Appointment, AppointmentInput, Charge, Day, Patient, Role } from "../shared/api"

const connectionString = process.env.TEST_DATABASE_URL
const schema = `operations_${randomUUID().replace(/-/g, "")}`
const reports: ReportStorage = {
  async put() { throw new Error("Unexpected report access") },
  async get() { throw new Error("Unexpected report access") },
  async remove() { throw new Error("Unexpected report access") },
}

describe.skipIf(!connectionString)("operations with PostgreSQL", () => {
  let admin: Pool
  let db: Pool
  let reception: Context
  let doctor: Context
  let secondDoctor: Context
  let manager: Context
  let billing: Context
  let otherReception: Context
  let otherDoctor: Context

  beforeAll(async () => {
    admin = new Pool({ connectionString })
    await admin.query(`CREATE SCHEMA ${schema}`)
    db = new Pool({ connectionString, options: `-c search_path=${schema},public` })
    for (const migration of ["001_platform.sql", "002_team.sql", "003_staff_professions.sql", "010_operations.sql", "011_single_active_arrival.sql", "012_one_current_consultation.sql"]) {
      const file = Bun.file(new URL(`../db/migrations/${migration}`, import.meta.url))
      await db.query(await file.text())
    }
    const first = await db.query<{ id: string }>("INSERT INTO practice (name) VALUES ('Synthetic A') RETURNING id")
    const second = await db.query<{ id: string }>("INSERT INTO practice (name) VALUES ('Synthetic B') RETURNING id")
    const practiceId = first.rows[0].id
    const otherPracticeId = second.rows[0].id

    async function staff(id: string, role: Role, practice = practiceId): Promise<Context> {
      await db.query("INSERT INTO membership (practice_id, user_id, name, roles) VALUES ($1, $2, $2, $3)",
        [practice, id, [role]])
      return {
        db, reports,
        actor: { userId: id, name: id, email: `${id}@example.test`, practiceId: practice, practiceName: "Synthetic", roles: [role] },
      }
    }
    reception = await staff("reception", "reception")
    doctor = await staff("doctor-one", "clinician")
    secondDoctor = await staff("doctor-two", "clinician")
    manager = await staff("manager", "manager")
    billing = await staff("billing", "billing")
    otherReception = await staff("reception-other", "reception", otherPracticeId)
    otherDoctor = await staff("doctor-other", "clinician", otherPracticeId)
  })

  afterAll(async () => {
    await db?.end()
    if (admin) {
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally {
        await admin.end()
      }
    }
  })

  async function send(context: Context, method: string, path: string, body?: unknown, headers?: HeadersInit) {
    const response = await handleOperations(new Request(`http://practice.test/api${path}`, {
      method, headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), context)
    if (!response) throw new Error(`No Operations route for ${method} ${path}`)
    return response
  }

  async function call<T>(context: Context, method: string, path: string, body?: unknown): Promise<T> {
    return (await send(context, method, path, body)).json() as Promise<T>
  }

  function person(context: Context, firstName: string) {
    return call<Patient>(context, "POST", "/patients", { firstName, lastName: "Example", birthDate: "1984-02-29" })
  }

  function slot(patient: Patient, startsAt: string, endsAt: string, clinicianId = doctor.actor.userId): AppointmentInput {
    return { patientId: patient.id, clinicianId, startsAt, endsAt }
  }

  async function failure(operation: Promise<unknown>, status: number, code: string) {
    const error = await operation.catch((value: unknown) => value)
    expect(error).toBeInstanceOf(HttpError)
    expect(error).toMatchObject({ status, code })
  }

  test("concurrent bookings, check-in and encounter start resolve once and preserve booking history", async () => {
    const patient = await person(reception, "Schedule")
    const booking = slot(patient, "2026-12-02T06:00:00Z", "2026-12-02T06:20:00Z")
    const simultaneous = await Promise.allSettled([
      call<Appointment>(reception, "POST", "/appointments", booking),
      call<Appointment>(reception, "POST", "/appointments", booking),
    ])
    const success = simultaneous.find((result) => result.status === "fulfilled")
    const conflict = simultaneous.find((result) => result.status === "rejected")
    expect(conflict?.reason).toMatchObject({ status: 409, code: "booking_conflict" })
    if (!success) throw new Error("Neither competing booking succeeded")
    const booked = success.value
    const adjacent = await call<Appointment>(reception, "POST", "/appointments",
      slot(patient, "2026-12-02T06:20:00Z", "2026-12-02T06:40:00Z"))

    const path = `/appointments/${booked.id}`
    await failure(call(reception, "PATCH", path, {
      revision: booked.revision, endsAt: "2026-12-02T06:25:00Z",
    }), 409, "booking_conflict")
    const moved = await call<Appointment>(reception, "PATCH", path,
      { revision: booked.revision, startsAt: "2026-12-02T06:05:00Z" })
    await failure(call(reception, "PATCH", path, { revision: booked.revision, status: "cancelled" }), 409, "stale_revision")
    await failure(call(billing, "POST", `${path}/check-in`, { identityConfirmed: true }), 403, "forbidden")
    const arrivals = await Promise.all([
      call<Appointment>(reception, "POST", `${path}/check-in`, { identityConfirmed: true }),
      call<Appointment>(reception, "POST", `${path}/check-in`, { identityConfirmed: true }),
    ])
    expect(arrivals[0]).toEqual(arrivals[1])
    expect(arrivals[0]).toMatchObject({ status: "arrived", revision: moved.revision + 1 })
    expect(arrivals[0].arrivedAt).toBeTruthy()
    await failure(call(reception, "POST", `/appointments/${adjacent.id}/check-in`, { identityConfirmed: true }),
      409, "already_checked_in")

    await failure(call(secondDoctor, "POST", `${path}/start`, {}), 403, "forbidden")
    const visits = await Promise.all([
      call<Appointment>(doctor, "POST", `${path}/start`, {}),
      call<Appointment>(doctor, "POST", `${path}/start`, {}),
    ])
    expect(visits[0]).toEqual(visits[1])
    expect(visits[0].encounterId).toBeTruthy()
    const ended = await call<Appointment>(doctor, "POST", `${path}/end`, {})
    expect(ended).toMatchObject({ startsAt: moved.startsAt, endsAt: booked.endsAt, status: "ready_for_checkout" })
    const { rows } = await db.query(`
      SELECT a.arrived_by, e.started_at >= a.arrived_at AS started_after_arrival,
        e.ended_at >= e.started_at AS ended_after_start, e.started_at <> a.starts_at AS actual_time_is_separate
      FROM appointment a JOIN encounter e ON e.practice_id = a.practice_id AND e.appointment_id = a.id
      WHERE a.practice_id = $1 AND a.id = $2
    `, [reception.actor.practiceId, booked.id])
    expect(rows).toEqual([{
      arrived_by: reception.actor.userId, started_after_arrival: true, ended_after_start: true, actual_time_is_separate: true,
    }])
    const history = await db.query(`
      SELECT status, starts_at FROM appointment_revision
      WHERE practice_id = $1 AND appointment_id = $2 ORDER BY revision
    `, [reception.actor.practiceId, booked.id])
    expect(history.rows.map(({ status }) => status)).toEqual([
      "booked", "booked", "arrived", "in_consultation", "ready_for_checkout",
    ])
    expect(history.rows[0].starts_at.toISOString()).toBe(booked.startsAt)
    expect(history.rows[1].starts_at.toISOString()).toBe(moved.startsAt)
    const receipt = await db.query("SELECT actor_id FROM audit_event WHERE practice_id = $1 AND resource_id = $2 AND action = $3",
      [reception.actor.practiceId, booked.id, "appointment.checked_in"])
    expect(receipt.rows).toEqual([{ actor_id: reception.actor.userId }])
    expect(adjacent.startsAt).toBe(booked.endsAt)
    await call(reception, "PATCH", `/appointments/${adjacent.id}`, { revision: adjacent.revision, status: "cancelled" })
    expect(await call(reception, "POST", "/appointments", slot(patient, adjacent.startsAt, adjacent.endsAt)))
      .toMatchObject({ status: "booked", startsAt: adjacent.startsAt })
  })

  test("a lost or failed handover reconciles on one invoice before closure and after correction", async () => {
    const patient = await person(reception, "Billing")
    const appointment = await call<Appointment>(reception, "POST", "/appointments",
      slot(patient, "2026-12-02T10:00:00Z", "2026-12-02T10:30:00Z"))
    const path = `/appointments/${appointment.id}`
    await call(reception, "POST", `${path}/check-in`, { identityConfirmed: true })
    const started = await call<Appointment>(doctor, "POST", `${path}/start`, {})
    const visit = `/encounters/${started.encounterId}`
    expect(await call<{ charge: Charge | null }>(doctor, "GET", `${visit}/charge`)).toEqual({ charge: null })
    await failure(call(otherReception, "GET", `${visit}/charge`), 404, "not_found")
    const lines = [{ description: "Consultation", amountCents: 45000, code: "SYN001" }]
    const approval = { revision: null, lines }
    const approved = await Promise.all([
      call<Charge>(doctor, "PUT", `${visit}/charge`, approval),
      call<Charge>(doctor, "PUT", `${visit}/charge`, approval),
    ])
    expect(approved[0]).toEqual(approved[1])
    expect(approved[0]).toMatchObject({ revision: 1, status: "pending", invoiceReference: null })
    await failure(send(billing, "GET", `${visit}/handover/file`), 409, "invalid_transition")
    await call(doctor, "POST", `${path}/end`, {})
    await failure(call(reception, "POST", `${path}/close`, {}), 409, "invalid_transition")

    const firstFile = await send(billing, "GET", `${visit}/handover/file`)
    const firstSnapshot = await firstFile.text()
    expect(firstFile.headers.get("Content-Disposition")).toContain("-r1.json")
    expect(JSON.parse(firstSnapshot)).toMatchObject({ revision: 1, lines, reference: approved[0].reference })
    await call(billing, "POST", `${visit}/handover`, { revision: 1, status: "exported" })
    await call(billing, "POST", `${visit}/handover`, { revision: 1, status: "uncertain" })
    await failure(send(billing, "GET", `${visit}/handover/file`), 409, "handover_unresolved")
    await failure(call(billing, "POST", `${visit}/handover`, { revision: 1, status: "exported" }),
      409, "handover_unresolved")
    const correctedLines = [{ description: "Corrected consultation", amountCents: 42000 }]
    const correction = { revision: 1, lines: correctedLines, reason: "Corrected the approved amount" }
    await failure(call(doctor, "PUT", `${visit}/charge`, correction), 409, "handover_unresolved")
    await call(billing, "POST", `${visit}/handover`, { revision: 1, status: "failed" })
    await call(billing, "POST", `${visit}/handover`, { revision: 1, status: "exported" })

    const receipt = { revision: 1, status: "accepted", invoiceReference: "SYN-001" }
    const accepted = await Promise.all([
      call<Charge>(billing, "POST", `${visit}/handover`, receipt),
      call<Charge>(billing, "POST", `${visit}/handover`, receipt),
    ])
    expect(accepted[0]).toEqual(accepted[1])
    expect(accepted[0]).toMatchObject({ status: "accepted", invoiceReference: "SYN-001" })
    await failure(call(billing, "POST", `${visit}/handover`, { ...receipt, invoiceReference: "SYN-002" }),
      409, "invoice_reference_conflict")
    expect(await (await send(billing, "GET", `${visit}/handover/file`)).text()).toBe(firstSnapshot)
    expect(await call(reception, "POST", `${path}/close`, {})).toMatchObject({ status: "closed" })

    await failure(call(doctor, "PUT", `${visit}/charge`, { revision: 1, lines: correctedLines }), 400, "invalid_input")
    const revised = await call<Charge>(doctor, "PUT", `${visit}/charge`, correction)
    expect(await call<Charge>(doctor, "PUT", `${visit}/charge`, correction)).toEqual(revised)
    expect(revised).toMatchObject({ revision: 2, status: "pending", reference: approved[0].reference, invoiceReference: "SYN-001" })
    const secondFile = await call(billing, "GET", `${visit}/handover/file`)
    expect(secondFile).toMatchObject({ revision: 2, supersedesRevision: 1, lines: correctedLines, invoiceReference: "SYN-001" })
    const checkout = await call<{ items: { appointment: Appointment; charge: Charge }[] }>(billing, "GET", "/checkout")
    expect(checkout.items.find((item) => item.appointment.id === appointment.id)).toMatchObject({
      appointment: { status: "closed" }, charge: { revision: 2, status: "pending" },
    })
    await failure(call(billing, "POST", `${visit}/handover`, receipt), 409, "stale_revision")
    expect(await call(billing, "POST", `${visit}/handover`, { revision: 2, status: "accepted" })).toMatchObject({
      reference: approved[0].reference, revision: 2, status: "accepted", invoiceReference: "SYN-001",
    })

    const revisions = await db.query("SELECT revision, lines FROM charge_revision WHERE practice_id = $1 AND encounter_id = $2 ORDER BY revision",
      [reception.actor.practiceId, started.encounterId])
    expect(revisions.rows).toEqual([{ revision: 1, lines }, { revision: 2, lines: correctedLines }])
    const handover = await db.query(`
      SELECT revision, status FROM charge_handover_event
      WHERE practice_id = $1 AND encounter_id = $2 ORDER BY id
    `, [reception.actor.practiceId, started.encounterId])
    expect(handover.rows).toEqual([
      { revision: 1, status: "exported" }, { revision: 1, status: "uncertain" }, { revision: 1, status: "failed" },
      { revision: 1, status: "exported" }, { revision: 1, status: "accepted" }, { revision: 2, status: "accepted" },
    ])
  })

  test("Johannesburg diary and walk-in retries are scoped to the actor and practice", async () => {
    const patient = await person(reception, "Walk-in")
    await failure(person(reception, "walk-in"), 409, "potential_duplicate")
    const otherPatient = await person(otherReception, "Walk-in")
    const walkIn = {
      ...slot(patient, "2026-12-01T22:00:00Z", "2026-12-01T22:30:00Z"),
      identityConfirmed: true,
      requestId: "synthetic-arrival-request",
    }
    const repeat = await Promise.all([
      call<Appointment>(reception, "POST", "/appointments/walk-in", walkIn),
      call<Appointment>(reception, "POST", "/appointments/walk-in", walkIn),
    ])
    expect(repeat[0]).toEqual(repeat[1])
    expect(repeat[0]).toMatchObject({ walkIn: true, status: "arrived" })
    await failure(call(reception, "POST", "/appointments/walk-in", { ...walkIn, patientId: otherPatient.id }),
      409, "request_conflict")
    const other = await call<Appointment>(otherReception, "POST", "/appointments/walk-in",
      { ...walkIn, patientId: otherPatient.id, clinicianId: otherDoctor.actor.userId })
    expect(other.id).not.toBe(repeat[0].id)
    await failure(call(reception, "POST", `/appointments/${other.id}/check-in`, { identityConfirmed: true }), 404, "not_found")
    expect(await call<{ patients: Patient[] }>(reception, "GET", `/patients?query=${otherPatient.id}`)).toEqual({ patients: [] })
    expect(await call<{ patients: Patient[] }>(secondDoctor, "GET", "/patients?query=Walk-in")).toEqual({ patients: [] })

    const path = "/day?date=2026-12-02"
    const diary = await send(reception, "GET", path)
    const etag = diary.headers.get("ETag")
    if (!etag) throw new Error("Diary ETag missing")
    const day = await diary.json() as Day
    expect(day.appointments.some(({ id }) => id === repeat[0].id)).toBe(true)
    expect(day.appointments.some(({ id }) => id === other.id)).toBe(false)
    expect(day.availability).toContainEqual({
      clinicianId: doctor.actor.userId, beginsAt: "2026-12-02T06:00:00.000Z", endsAt: "2026-12-02T15:00:00.000Z",
    })
    expect((await call<Day>(reception, "GET", "/day?date=2026-12-01")).appointments).toEqual([])
    expect((await send(reception, "GET", path, undefined, { "If-None-Match": `W/${etag}` })).status).toBe(304)
    expect((await send(otherReception, "GET", path, undefined, { "If-None-Match": etag })).status).toBe(200)

    const clinicianDay = await call<Day>(secondDoctor, "GET", path)
    expect(clinicianDay.clinicians).toEqual([{ id: secondDoctor.actor.userId, name: secondDoctor.actor.name, profession: "doctor" }])
    expect(clinicianDay.appointments).toEqual([])
    await call(manager, "PUT", "/day/availability", {
      date: "2026-12-02", clinicianId: doctor.actor.userId, beginsAt: "2026-12-02T09:00:00+02:00",
      endsAt: "2026-12-02T16:00:00+02:00",
    })
    expect((await send(reception, "GET", path, undefined, { "If-None-Match": etag })).status).toBe(200)
  })
})

import { PDFDocument } from "pdf-lib"
import type { Pool } from "pg"
import type { Actor, Appointment, Charge, Chart, Day, ExpectedResult, Note, Patient, SchemeRequest } from "../shared/api"
import { handleClinical } from "../server/clinical"
import { handleOperations } from "../server/operations"
import type { ReportStorage } from "../server/platform"

function localDate(date: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date)
}

export async function seedWorkflow(
  db: Pool, reports: ReportStorage, practiceId: string,
  staffEmails: Record<"doctor" | "dentist" | "cover" | "desk" | "manager", string>,
) {
  const { rows: staff } = await db.query<Actor>(
    `SELECT m.user_id AS "userId", m.name, u.email, p.name AS "practiceName", m.practice_id AS "practiceId", m.roles
     FROM membership m JOIN "user" u ON u.id = m.user_id JOIN practice p ON p.id = m.practice_id
     WHERE m.practice_id = $1 AND m.revoked_at IS NULL`, [practiceId],
  )
  function member(email: string) {
    const actor = staff.find((user) => user.email === email)
    if (!actor) throw new Error(`Missing seeded member ${email}.`)
    return actor
  }
  const doctor = member(staffEmails.doctor)
  const dentist = member(staffEmails.dentist)
  const cover = member(staffEmails.cover)
  const desk = member(staffEmails.desk)
  const manager = member(staffEmails.manager)

  async function send<T>(actor: Actor, route: string, method = "GET", fields?: object | FormData) {
    const req = new Request(new URL(route, "http://127.0.0.1"), {
      method,
      headers: fields instanceof FormData || fields === undefined ? undefined : { "Content-Type": "application/json" },
      body: fields instanceof FormData ? fields : fields === undefined ? undefined : JSON.stringify(fields),
    })
    const context = { actor, db, reports }
    const res = await handleOperations(req, context) ?? await handleClinical(req, context)
    if (!res?.ok) throw new Error(`Could not seed ${route}: ${res ? await res.text() : "route missing"}`)
    return await res.json() as T
  }

  async function patient(firstName: string, lastName: string, birthDate: string) {
    const search = await send<{patients: Patient[]}>(desk, `/api/patients?query=${encodeURIComponent(lastName)}`)
    const existing = search.patients.find((row) =>
      row.firstName === firstName && row.lastName === lastName && row.birthDate === birthDate)
    return existing ?? send<Patient>(desk, "/api/patients", "POST", {
      firstName, lastName, birthDate, confirmDistinct: true,
    })
  }

  const today = new Date()
  const date = localDate(today)
  // 8 days gives the fixture a dated history and a consistent missing-result example.
  const prior = localDate(new Date(today.getTime() - 8 * 86400_000))
  const at = (day: string, time: string) => `${day}T${time}:00+02:00`
  async function roster(day: string, clinician: Actor) {
    const existing = await send<Day>(desk, `/api/day?date=${day}`)
    if (existing.availability.some(({ clinicianId }) => clinicianId === clinician.userId)) return
    await send(manager, "/api/day/availability", "PUT", {
      date: day, clinicianId: clinician.userId, beginsAt: at(day, "08:00"), endsAt: at(day, "17:00"),
    })
  }

  async function book(person: Patient, clinician: Actor, day: string, starts: string, ends: string) {
    const schedule = await send<Day>(desk, `/api/day?date=${day}`)
    const startsAt = at(day, starts)
    const existing = schedule.appointments.find((item) => item.patient.id === person.id &&
      item.clinicianId === clinician.userId && Date.parse(item.startsAt) === Date.parse(startsAt) &&
      !["cancelled", "no_show"].includes(item.status))
    return existing ?? send<Appointment>(desk, "/api/appointments", "POST", {
      patientId: person.id, clinicianId: clinician.userId, startsAt, endsAt: at(day, ends),
    })
  }

  const lead = await patient("Amahle", "Dube", "1987-05-22")
  const second = await patient("Kabelo", "Pillay", "1996-11-04")
  const third = await patient("Naledi", "Mokoena", "1980-09-19")
  const fourth = await patient("Thandi", "Jacobs", "1958-03-12")
  const dentalPatient = await patient("Lesedi", "Adams", "1992-02-18")
  await roster(date, doctor)
  await roster(date, cover)
  await roster(date, dentist)
  await roster(prior, doctor)
  await book(lead, doctor, date, "09:00", "09:25")
  await book(second, doctor, date, "09:30", "09:55")
  await book(third, doctor, date, "10:00", "10:25")
  await book(fourth, cover, date, "09:15", "09:40")
  await book(dentalPatient, dentist, date, "09:45", "10:15")

  let past = await book(lead, doctor, prior, "14:00", "14:25")
  if (past.status === "booked") {
    past = await send<Appointment>(desk, `/api/appointments/${past.id}/check-in`, "POST", { identityConfirmed: true })
  }
  if (past.status === "arrived") past = await send<Appointment>(doctor, `/api/appointments/${past.id}/start`, "POST", {})
  if (!past.encounterId) throw new Error("The historical fixture has no encounter")
  const encounter = `/api/encounters/${past.encounterId}`
  const chart = `/api/patients/${lead.id}/chart`
  const currentChart = await send<Chart>(doctor, chart)
  if (!currentChart.summaryVerifiedAt) {
    await send(doctor, `/api/patients/${lead.id}/summary`, "PUT", {
      conditions: ["Synthetic condition history"], medicines: ["Synthetic medicine A"],
      allergies: { status: "none", items: [] }, summarySource: "Synthetic baseline",
    })
  }
  if (!currentChart.notes.some(({ encounterId }) => encounterId === past.encounterId)) {
    await send(doctor, `${encounter}/identity`, "POST", {
      firstName: lead.firstName, lastName: lead.lastName, birthDate: lead.birthDate,
    })
    const note = await send<Note>(doctor, `${encounter}/note`, "PUT", {
      revision: null, text: "Synthetic historical consultation. Reviewed prior history and documented follow-up.",
    })
    const signed = await send<Note>(doctor, `${encounter}/note/sign`, "POST", { revision: note.revision })
    await send(doctor, `${encounter}/note/filing`, "POST", { revision: signed.revision, status: "confirmed" })
  }

  if (past.status === "in_consultation" || past.status === "ready_for_checkout") {
    const current = await send<{ charge: Charge | null }>(doctor, `${encounter}/charge`)
    const charge = current.charge ?? await send<Charge>(doctor, `${encounter}/charge`, "PUT", {
      revision: null, lines: [{ description: "Synthetic previous consult", amountCents: 58000 }],
    })
    if (past.status === "in_consultation") await send(doctor, `/api/appointments/${past.id}/end`, "POST", {})
    if (charge.status === "pending" || charge.status === "failed") {
      await send(desk, `${encounter}/handover`, "POST", { revision: charge.revision, status: "exported" })
    }
    if (charge.status !== "accepted") {
      await send(desk, `${encounter}/handover`, "POST", { revision: charge.revision, status: "accepted", invoiceReference: "MOCK-BASELINE-001" })
    }
    await send(desk, `/api/appointments/${past.id}/close`, "POST", {})
  }

  for (const [title, studyReference] of [["Pathology report", ""], ["MRI report", "SYN-STUDY-894"]]) {
    if (currentChart.reports.some((report) => report.title === title)) continue
    const doc = await PDFDocument.create()
    doc.addPage().drawText(`${title} — synthetic fixture`, { x: 36, y: 760, size: 14 })
    const form = new FormData()
    for (const [field, value] of Object.entries({
      title, studyReference, source: "Synthetic Diagnostics", reportDate: prior, patientId: lead.id,
      encounterId: past.encounterId, assigneeId: doctor.userId, dueAt: at(date, "12:00"),
    })) {
      if (value) form.set(field, value)
    }
    form.set("file", new Blob([new Uint8Array(await doc.save())], { type: "application/pdf" }), "synthetic-report.pdf")
    await send(desk, "/api/reports", "POST", form)
  }
  const review = await send<{ expected: ExpectedResult[] }>(doctor, "/api/reports")
  if (!review.expected.some(({ patientId, test }) => patientId === lead.id && test === "Synthetic follow-up result")) {
    await send(doctor, "/api/results/expected", "POST", {
      patientId: lead.id, test: "Synthetic follow-up result", dueAt: at(prior, "15:00"), assigneeId: doctor.userId,
    })
  }

  const queue = await send<{requests: SchemeRequest[]}>(desk, "/api/scheme")
  if (!queue.requests.some(({ reference }) => reference === "MOCK-SCHEME-SEED-001")) {
    const request = await send<SchemeRequest>(desk, "/api/scheme", "POST", {
      patientId: lead.id, reference: "MOCK-SCHEME-SEED-001", title: "Synthetic follow-up information",
      category: "claim", recipient: "mock-recipient", dueAt: at(date, "16:00"),
    })
    await send(desk, `/api/scheme/${request.id}/verify`, "POST", {
      verified: true, clinicianId: doctor.userId, recipient: request.recipient,
    })
  }
}

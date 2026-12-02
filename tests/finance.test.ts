import { afterAll, expect, test } from "bun:test"
import { type Actor, type Appointment, type Charge, type Day, type FinanceAccount, type FinanceDay, type FinanceEntry, type Note, type Patient } from "../shared/api"
import { createApp } from "../server/app"
import { database } from "../server/config"
import { migrate } from "../scripts/migrate"
import { client, demoPassword, enroll, memoryReports, namedUser, origin } from "./http-fixture"

const url = process.env.TEST_DATABASE_URL
const db = url ? database(url) : undefined
afterAll(async () => db?.end())

async function ok<T = unknown>(response: Promise<Response>) {
  const result = await response
  if (!result.ok) throw new Error(`Expected success, received ${result.status}: ${await result.text()}`)
  return await result.json() as T
}

test("a dental visit shares reception and checkout but only finance can reconcile its payments", async () => {
  if (!db) throw new Error("Run bun run test.")
  const app = createApp(db, { baseURL: origin, secret: crypto.randomUUID() + crypto.randomUUID(), reports: memoryReports() })
  await migrate(db, app.auth)
  const { rows: [practice, other] } = await db.query<{ id: string }>(
    "INSERT INTO practice(name) VALUES ('Dental Demo'), ('Another Finance Demo') RETURNING id",
  )
  await namedUser(db, app, practice.id, "desk@dental.test", "Dental Desk", ["reception", "billing"])
  await namedUser(db, app, practice.id, "doctor@dental.test", "Demo Doctor", ["clinician"])
  await namedUser(db, app, practice.id, "admin@dental.test", "Demo Admin", ["manager", "billing", "finance"])
  await namedUser(db, app, other.id, "admin@another-finance.test", "Other Admin", ["finance"])
  const desk = client(app), doctor = client(app), dentist = client(app), finance = client(app), outsider = client(app)
  await enroll(desk, "desk@dental.test")
  await enroll(doctor, "doctor@dental.test")
  await enroll(finance, "admin@dental.test")
  await enroll(outsider, "admin@another-finance.test")

  const { token } = await ok<{ token: string }>(finance("/api/team/invitations", "POST", {
    email: "dentist@dental.test", name: "Demo Dentist", roles: ["clinician"], profession: "dentist",
  }))
  await ok(dentist("/api/invitations/accept", "POST", { token, password: demoPassword }))
  await enroll(dentist, "dentist@dental.test")
  const { actor } = await ok<{ actor: Actor }>(dentist("/api/session"))
  expect(actor.profession).toBe("dentist")
  expect((await ok<{ actor: Actor }>(doctor("/api/session"))).actor.profession).toBe("doctor")

  const date = "2030-06-12"
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
  const identity = { firstName: "Lesedi", lastName: "Test", birthDate: "1992-02-18" }
  const patient = await ok<Patient>(desk("/api/patients", "POST", identity))
  const booked = await ok<Appointment>(desk("/api/appointments", "POST", {
    patientId: patient.id, clinicianId: actor.userId, startsAt: `${date}T09:00:00+02:00`, endsAt: `${date}T09:30:00+02:00`,
  }))
  const day = `/api/day?date=${date}`
  expect((await ok<Day>(desk(day))).clinicians.map(({ profession }) => profession).sort()).toEqual(["dentist", "doctor"])
  expect((await ok<Day>(doctor(day))).appointments).toHaveLength(0)
  expect((await ok<Day>(dentist(day))).appointments.map(({ id }) => id)).toEqual([booked.id])
  await ok(desk(`/api/appointments/${booked.id}/check-in`, "POST", { identityConfirmed: true }))
  const started = await ok<Appointment>(dentist(`/api/appointments/${booked.id}/start`, "POST", {}))
  const visit = `/api/encounters/${started.encounterId}`
  const account = `/api/finance/accounts/${started.encounterId}`
  const noteText = "Synthetic dental finding. Tooth 36, occlusal surface. Treatment plan discussed."
  await ok(dentist(`${visit}/identity`, "POST", identity))
  const draft = await ok<Note>(dentist(`${visit}/note`, "PUT", { revision: null, text: noteText }))
  expect((await ok<Note>(dentist(`${visit}/note/sign`, "POST", { revision: draft.revision }))).text).toBe(noteText)
  expect((await finance(`/api/patients/${patient.id}/chart`)).status).toBe(403)
  expect((await finance(`${visit}/note`)).status).toBe(403)
  expect((await dentist(account)).status).toBe(403)
  expect((await outsider(account)).status).toBe(404)

  const charge = await ok<Charge>(dentist(`${visit}/charge`, "PUT", {
    revision: null, lines: [{ description: "Synthetic dental charge", amountCents: 80000 }],
  }))
  await ok(dentist(`/api/appointments/${booked.id}/end`, "POST", {}))
  const post = (fields: object) => finance(`${account}/entries`, "POST", { requestId: crypto.randomUUID(), ...fields })
  const card = { kind: "payment", method: "card", amountCents: 45000, reference: "CARD-123" }
  expect((await post(card)).status).toBe(409)

  async function accept(revision: number) {
    await ok(finance(`${visit}/handover`, "POST", { revision, status: "exported" }))
    await ok(finance(`${visit}/handover`, "POST", { revision, status: "accepted", invoiceReference: "DENTAL-100" }))
  }
  await accept(charge.revision)
  await ok(finance(`/api/appointments/${booked.id}/close`, "POST", {}))
  expect((await desk(`${account}/entries`, "POST", { ...card, requestId: crypto.randomUUID() })).status).toBe(403)
  const same = { ...card, requestId: crypto.randomUUID() }
  const [first, retry] = await Promise.all([ok<FinanceEntry>(post(same)), ok<FinanceEntry>(post(same))])
  expect(first.id).toBe(retry.id)
  const duplicate = await post({ ...card, amountCents: 30000 })
  expect((await duplicate.json() as { code: string }).code).toBe("duplicate_reference")
  expect((await post({ ...card, reference: "CARD-456" })).status).toBe(409)
  await ok(post({ kind: "payment", method: "cash", amountCents: 35000 }))
  const detail = () => ok<{ account: FinanceAccount; entries: FinanceEntry[] }>(finance(account))
  expect((await detail()).account).toMatchObject({ profession: "dentist", balanceCents: 0, invoiceReference: "DENTAL-100" })
  expect((await ok<FinanceDay>(finance(`/api/finance?date=${today}&view=open`))).accounts).toHaveLength(0)
  expect((await ok<FinanceDay>(finance(`/api/finance?date=${date}&view=service`))).accounts).toHaveLength(1)
  const receipt = `/api/finance/entries/${first.id}/receipt`
  expect(await (await finance(receipt)).text()).toContain("DENTAL-100")
  expect((await outsider(receipt)).status).toBe(404)

  const correction = await ok<Charge>(dentist(`${visit}/charge`, "PUT", {
    revision: charge.revision, lines: [{ description: "Corrected synthetic dental charge", amountCents: 55000 }], reason: "Incorrect original fee",
  }))
  expect((await detail()).account).toMatchObject({ approvedCents: 55000, invoicedCents: 80000, balanceCents: 0 })
  const refund = { kind: "refund", method: "card", amountCents: 25000, reference: "REFUND-123", reason: "Invoice correction" }
  expect((await post(refund)).status).toBe(409)
  await accept(correction.revision)
  expect((await detail()).account.balanceCents).toBe(-25000)
  const credit = await ok<FinanceEntry>(post(refund))
  expect((await detail()).account.balanceCents).toBe(0)
  await ok(post({ kind: "reversal", reversesEntryId: credit.id, reason: "Refund was not processed" }))
  await ok(post({ kind: "reversal", reversesEntryId: first.id, reason: "Wrong account allocated" }))
  expect((await detail()).account.balanceCents).toBe(20000)
  expect(await (await finance(receipt)).text()).toContain("This acknowledgement is void")
  expect((await ok<FinanceDay>(finance(`/api/finance?date=${today}&view=open`))).totals).toEqual({ cash: 35000, card: 0, eft: 0, biller: 0 })
}, 30000)

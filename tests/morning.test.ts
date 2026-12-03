import { afterAll, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { copyFile, mkdtemp, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PDFDocument } from "pdf-lib"
import { type Actor, type Appointment, type Charge, type Chart, type Day, type Note, type Patient, type Report, type SchemeRequest } from "../shared/api"
import { createApp } from "../server/app"
import { database } from "../server/config"
import { privateReports, reportScanner } from "../server/report-storage"
import { migrate } from "../scripts/migrate"
import { client, demoPassword, enroll, namedUser, origin, totp } from "./http-fixture"

const url = process.env.TEST_DATABASE_URL
const db = url ? database(url) : undefined
afterAll(async () => db?.end())

async function ok<T>(response: Response | Promise<Response>, status?: number) {
  const value = await response
  if (!value.ok) throw new Error(`Status ${value.status} for expected success: ${await value.text()}`)
  if (status !== undefined) expect(value.status).toBe(status)
  return await value.json() as T
}

test("a synthetic morning keeps diary, signed records, checkout, results and scheme disclosure consistent", async () => {
  if (!db) throw new Error("Run bun run test.")
  const directory = await mkdtemp(join(tmpdir(), "practice-relay-morning-"))
  const key = randomBytes(32)
  const secret = randomBytes(32).toString("hex")
  const app = createApp(db, {
    baseURL: origin,
    secret,
    reports: privateReports(directory, key, reportScanner(undefined, true)),
  })
  await migrate(db, app.auth)

  const { rows: [practice, other] } = await db.query<{ id: string }>(
    "INSERT INTO practice(name) VALUES ('Synthetic Day Practice'), ('Other Synthetic Practice') RETURNING id",
  )
  await namedUser(db, app, practice.id, "reception@morning.test", "Kea Reception", ["reception", "billing", "intake"])
  const clinicianId = await namedUser(db, app, practice.id, "doctor@morning.test", "Dr Amani", ["clinician"])
  await namedUser(db, app, practice.id, "sender@morning.test", "Sethu Sender", ["sender"])
  await namedUser(db, app, other.id, "other@morning.test", "Dr Other", ["clinician"])
  const desk = client(app)
  const doctor = client(app)
  const sender = client(app)
  const outsider = client(app)
  await enroll(desk, "reception@morning.test")
  const doctorTotp = await enroll(doctor, "doctor@morning.test")
  await enroll(sender, "sender@morning.test")
  await enroll(outsider, "other@morning.test")
  expect((await ok<{actor: Actor}>(doctor("/api/session"))).actor.userId).toBe(clinicianId)

  const date = "2030-06-12"
  const at = (time: string) => `${date}T${time}:00+02:00`
  const dayPath = `/api/day?date=${date}`
  const firstDay = await desk(dayPath)
  const etag = firstDay.headers.get("etag")
  expect(etag).toBeTruthy()
  expect((await desk(dayPath, "GET", undefined, { "If-None-Match": etag! })).status).toBe(304)

  const identity = { firstName: "Amahle", lastName: "Example", birthDate: "1988-04-09" }
  const patient = await ok<Patient>(desk("/api/patients", "POST", identity))
  expect((await desk("/api/patients", "POST", identity)).status).toBe(409)
  const similarPatient = await ok<Patient>(desk("/api/patients", "POST", { ...identity, birthDate: "1988-04-10", confirmDistinct: true }))
  const firstSlot = { patientId: patient.id, clinicianId, startsAt: at("09:00"), endsAt: at("09:20") }
  const appointment = await ok<Appointment>(desk("/api/appointments", "POST", firstSlot))
  const arrivals = await Promise.all([1, 2].map(() => desk(`/api/appointments/${appointment.id}/check-in`, "POST", { identityConfirmed: true })))
  expect(arrivals.every((result) => result.ok)).toBe(true)
  const booking = await ok<Appointment>(desk("/api/appointments", "POST", {
    ...firstSlot, patientId: similarPatient.id, startsAt: at("09:20"), endsAt: at("09:40"),
  }))
  const conflict = await desk(`/api/appointments/${booking.id}`, "PATCH", {
    revision: booking.revision, startsAt: at("09:15"), endsAt: at("09:35"),
  })
  expect(conflict.status).toBe(409)
  const walkIn = await ok<Appointment>(desk("/api/appointments/walk-in", "POST", {
    ...firstSlot, patientId: similarPatient.id, startsAt: at("09:40"), endsAt: at("10:00"),
    identityConfirmed: true, requestId: crypto.randomUUID(),
  }))
  const updated = await desk(dayPath, "GET", undefined, { "If-None-Match": etag! })
  expect(updated.status).toBe(200)
  const day = await updated.json() as Day
  expect(day.appointments.filter((item) => item.id === appointment.id && item.status === "arrived")).toHaveLength(1)

  const started = await ok<Appointment>(doctor(`/api/appointments/${appointment.id}/start`, "POST", {}))
  expect((await doctor(`/api/appointments/${walkIn.id}/start`, "POST", {})).status).toBe(409)
  const encounter = `/api/encounters/${started.encounterId}`
  const chartPath = `/api/patients/${patient.id}/chart`
  expect((await ok<Chart>(doctor(chartPath))).patient.id).toBe(patient.id)
  expect([403, 404]).toContain((await outsider(chartPath)).status)
  expect([403, 404]).toContain((await desk(chartPath)).status)
  expect((await doctor(`${encounter}/identity`, "POST", { ...identity, birthDate: "1988-04-10" })).status).toBe(409)
  await ok(doctor(`${encounter}/identity`, "POST", identity))
  const draft = await ok<Note>(doctor(`${encounter}/note`, "PUT", {
    revision: null, text: "Synthetic SOAP note. Patient identifiers confirmed.",
  }))
  expect([409, 422]).toContain((await doctor(`${encounter}/note/sign`, "POST", { revision: draft.revision + 1 })).status)

  const chargeBody = { revision: null, lines: [{ description: "Synthetic consultation", amountCents: 60000 }] }
  const charge = await ok<Charge>(doctor(`${encounter}/charge`, "PUT", chargeBody))
  await ok<Appointment>(doctor(`/api/appointments/${appointment.id}/end`, "POST", {}))
  const exported = await desk(`${encounter}/handover/file`)
  expect(exported.ok).toBe(true)
  expect(await exported.text()).toContain(charge.reference)
  await ok<Charge>(desk(`${encounter}/handover`, "POST", { revision: charge.revision, status: "exported" }))
  await ok<Charge>(desk(`${encounter}/handover`, "POST", { revision: charge.revision, status: "uncertain" }))
  const billerAck = { revision: charge.revision, status: "accepted", invoiceReference: "MOCK-INV-007" }
  await ok<Charge>(desk(`${encounter}/handover`, "POST", billerAck))
  expect((await ok<Charge>(desk(`${encounter}/handover`, "POST", billerAck))).reference).toBe(charge.reference)
  await ok<Appointment>(desk(`/api/appointments/${appointment.id}/close`, "POST", {}))

  const signed = await ok<Note>(doctor(`${encounter}/note/sign`, "POST", { revision: draft.revision }))
  await ok<Note>(doctor(`${encounter}/note/filing`, "POST", { revision: signed.revision, status: "failed", reason: "Synthetic filing interruption" }))
  const filed = await ok<Note>(doctor(`${encounter}/note/filing`, "POST", { revision: signed.revision, status: "confirmed" }))
  expect(filed.filingStatus).toBe("confirmed")
  const amendment = await ok<Note>(doctor(`${encounter}/note`, "PUT", {
    revision: signed.revision, text: "Synthetic amended clinical note.", amendmentReason: "Added synthetic follow-up",
  }))
  const amended = await ok<Note>(doctor(`${encounter}/note/sign`, "POST", { revision: amendment.revision }))
  const original = await doctor(`${encounter}/note/export?revision=${signed.revision}&format=text`)
  expect(original.ok).toBe(true)
  expect(await original.text()).toContain("Synthetic SOAP note")
  const pdf = await doctor(`${encounter}/note/export?revision=${amended.revision}&format=pdf`)
  expect(pdf.ok).toBe(true)
  expect((await PDFDocument.load(await pdf.arrayBuffer())).getPageCount()).toBeGreaterThan(0)

  const document = await PDFDocument.create()
  document.addPage().drawText("Synthetic lab report")
  const labBytes = await document.save()
  function upload(title: string, extra = {}) {
    const form = new FormData()
    const fields = {
      title, source: "Synthetic Lab", reportDate: date, patientId: patient.id,
      encounterId: started.encounterId!, assigneeId: clinicianId, dueAt: at("12:00"), ...extra,
    }
    for (const [field, value] of Object.entries(fields)) form.set(field, String(value))
    form.set("file", new Blob([new Uint8Array(labBytes)], { type: "application/pdf" }), "synthetic.pdf")
    return form
  }
  const lab = await ok<Report>(desk("/api/reports", "POST", upload("Lab report")))
  await ok<Report>(doctor(`/api/reports/${lab.id}/review`, "POST", { revision: lab.revision, action: "No action" }))
  const correction = await ok<Report>(desk("/api/reports", "POST", upload("Corrected lab report", {
    replacesId: lab.id, revision: lab.revision,
  })))
  expect(correction.revision).toBeGreaterThan(lab.revision)
  expect(correction.status).toBe("awaiting_review")
  const mri = await ok<Report>(desk("/api/reports", "POST", upload("MRI report", { studyReference: "SYN-STUDY-23" })))
  expect(mri.studyReference).toBe("SYN-STUDY-23")
  expect([403, 404]).toContain((await outsider(`/api/reports/${lab.id}/file?revision=${lab.revision}`)).status)
  expect([403, 404]).toContain((await desk(`/api/reports/${lab.id}/file?revision=${lab.revision}`)).status)
  const verifiedFile = await doctor(`/api/reports/${lab.id}/file?revision=${lab.revision}`)
  expect(verifiedFile.ok).toBe(true)
  expect(new Uint8Array(await verifiedFile.arrayBuffer())).toEqual(new Uint8Array(labBytes))

  const request = await ok<SchemeRequest>(desk("/api/scheme", "POST", {
    patientId: patient.id, reference: "MOCK-SCHEME-12", title: "Synthetic funding query",
    category: "claim", recipient: "mock-recipient", dueAt: at("14:00"),
  }))
  const scheme = `/api/scheme/${request.id}`
  await ok<SchemeRequest>(desk(`${scheme}/verify`, "POST", { verified: true, clinicianId, recipient: request.recipient }))
  const draftResponse = await ok<SchemeRequest>(doctor(`${scheme}/response`, "PUT", {
    revision: null, body: "Synthetic clinical motivation", reportId: correction.id, reportRevision: correction.revision,
  }))
  const missingAuthority = await doctor(`${scheme}/approve`, "POST", { revision: draftResponse.response!.revision })
  expect(missingAuthority.status).toBe(409)
  expect(await missingAuthority.json()).toMatchObject({ code: "authority_pending" })
  const response = await ok<SchemeRequest>(doctor(`${scheme}/response`, "PUT", {
    revision: draftResponse.response!.revision, body: "Synthetic clinical motivation", reportId: correction.id, reportRevision: correction.revision,
    authority: "Synthetic purpose-specific authority",
  }))
  const revision = response.response!.revision
  expect([403, 409, 422]).toContain((await sender(`${scheme}/send`, "POST", { revision, outcome: "sent" })).status)
  await ok<SchemeRequest>(doctor(`${scheme}/approve`, "POST", { revision }))
  const held = await ok<SchemeRequest>(sender(`${scheme}/send`, "POST", { revision, outcome: "uncertain" }))
  expect(held.state).toBe("uncertain")
  const resolved = await ok<SchemeRequest>(sender(`${scheme}/reconcile`, "POST", {
    revision, receiptReference: "MOCK-RECEIPT-7", decision: "partial",
  }))
  expect(resolved.receiptReference).toBe("MOCK-RECEIPT-7")
  expect(resolved.decision).toBe("partial")
  const operatorQueue = await ok<{requests: SchemeRequest[]}>(desk("/api/scheme"))
  const tracked = operatorQueue.requests.find((item) => item.id === request.id)
  expect(tracked).toMatchObject({ patientName: "Amahle Example", responseRevision: revision })
  expect(tracked?.response?.body).toBeUndefined()
  const exportFile = await ok<{ reportOriginals: Array<{ reportId: string; revision: number; contentBase64: string }> }>(
    doctor(`${chartPath}/export`),
  )
  expect(exportFile.reportOriginals).toContainEqual({
    reportId: lab.id, revision: lab.revision, contentBase64: Buffer.from(labBytes).toString("base64"),
  })
  expect((await db.query("SELECT 1 FROM audit_event WHERE action = 'access_denied' LIMIT 1")).rowCount).toBe(1)

  // The backup is taken while this isolated app has no writes in flight.
  const restoredDirectory = await mkdtemp(join(tmpdir(), "practice-relay-restored-files-"))
  for (const id of await readdir(directory)) await copyFile(join(directory, id), join(restoredDirectory, id))
  const backup = Bun.spawnSync(["pg_dump", "--no-owner", "--no-privileges", "--dbname", url!])
  if (backup.exitCode !== 0) throw new Error(backup.stderr.toString())
  const restoreName = `practice_relay_restore_${crypto.randomUUID().replaceAll("-", "")}`
  await db.query(`CREATE DATABASE "${restoreName}"`)
  const restoreUrl = new URL(url!)
  restoreUrl.pathname = `/${restoreName}`
  const restoredDb = database(restoreUrl.href)
  try {
    const { rows: [version] } = await db.query<{ server_version_num: string }>("SHOW server_version_num")
    const dump = backup.stdout.toString()
    const compatibleDump = Number(version.server_version_num) < 170000
      ? dump.replace(/^SET transaction_timeout = 0;$/m, "")
      : dump
    const imported = Bun.spawnSync(["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "--dbname", restoreUrl.href], {
      stdin: new Blob([compatibleDump]),
    })
    if (imported.exitCode !== 0) throw new Error(imported.stderr.toString())

    const restored = createApp(restoredDb, {
      baseURL: origin, secret,
      reports: privateReports(restoredDirectory, key, reportScanner(undefined, true)),
    })
    const restoredDoctor = client(restored)
    const challenge = await restoredDoctor("/api/auth/sign-in/email", "POST", {
      email: "doctor@morning.test", password: demoPassword,
    })
    expect(challenge.ok).toBe(true)
    expect((await restoredDoctor("/api/auth/two-factor/verify-totp", "POST", { code: totp(doctorTotp) })).ok).toBe(true)
    const restoredChart = await ok<Chart>(restoredDoctor(chartPath))
    expect(restoredChart.notes.map((item) => item.revision)).toContain(amended.revision)
    const restoredReport = await restoredDoctor(`/api/reports/${lab.id}/file?revision=${lab.revision}`)
    expect(restoredReport.ok).toBe(true)
    expect(new Uint8Array(await restoredReport.arrayBuffer())).toEqual(new Uint8Array(labBytes))
  } finally {
    await restoredDb.end()
    const { rows: [target] } = await db.query("SELECT datname FROM pg_database WHERE datname = $1", [restoreName])
    if (target?.datname === restoreName) {
      console.log(`Removing temporary restore database ${restoreName}`)
      await db.query(`DROP DATABASE "${restoreName}" WITH (FORCE)`)
    }
  }
}, 20_000)

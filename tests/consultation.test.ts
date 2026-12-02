import { afterAll, expect, test } from "bun:test"
import type { Appointment, Charge, Chart, Note, Patient } from "../shared/api"
import { recordingDisclosureVersion, type RecordingStatus } from "../shared/recording"
import { createApp } from "../server/app"
import { database } from "../server/config"
import { migrate } from "../scripts/migrate"
import { client, enroll, memoryReports, namedUser, origin } from "./http-fixture"

const url = process.env.TEST_DATABASE_URL
const db = url ? database(url) : undefined
afterAll(async () => db?.end())

async function ok<T = unknown>(request: Promise<Response>) {
  const reply = await request
  if (!reply.ok) throw new Error(`Expected success, got ${reply.status}: ${await reply.text()}`)
  return await reply.json() as T
}

test("signed consultations and audio stay with the verified patient and assigned clinician", async () => {
  if (!db) throw new Error("Run bun run test.")
  let blobs = 0
  const store = memoryReports()
  const reports = {
    ...store,
    async put(bytes: Uint8Array) { const id = await store.put(bytes); blobs++; return id },
    async remove(id: string) { await store.remove(id); blobs-- },
  }
  const app = createApp(db, { baseURL: origin, secret: crypto.randomUUID() + crypto.randomUUID(), reports })
  await migrate(db, app.auth)
  const { rows: [practice] } = await db.query<{ id: string }>("INSERT INTO practice(name) VALUES ('Consultation Demo') RETURNING id")
  const doctorId = await namedUser(db, app, practice.id, "doctor@consultation.test", "Demo Doctor", ["clinician"])
  const dentistId = await namedUser(db, app, practice.id, "dentist@consultation.test", "Demo Dentist", ["clinician"])
  await db.query("UPDATE membership SET profession='dentist' WHERE practice_id=$1 AND user_id=$2", [practice.id, dentistId])
  await namedUser(db, app, practice.id, "desk@consultation.test", "Demo Desk", ["reception", "billing"])
  const doctor = client(app), dentist = client(app), desk = client(app)
  await enroll(doctor, "doctor@consultation.test")
  await enroll(dentist, "dentist@consultation.test")
  await enroll(desk, "desk@consultation.test")

  const identity = { firstName: "Lesedi", lastName: "Sample", birthDate: "1978-10-23" }
  const patient = await ok<Patient>(desk("/api/patients", "POST", identity))
  async function start(clinicianId: string, clinician: typeof doctor, hour: string) {
    const appointment = await ok<Appointment>(desk("/api/appointments", "POST", {
      patientId: patient.id, clinicianId, startsAt: `2030-06-12T${hour}:00:00+02:00`, endsAt: `2030-06-12T${hour}:30:00+02:00`,
    }))
    const visit = `/api/appointments/${appointment.id}`
    const preview = `${visit}/chart`
    expect((await desk(preview)).status).toBe(403)
    expect((await (clinician === doctor ? dentist : doctor)(preview)).status).toBe(404)
    expect((await ok<Chart>(clinician(preview))).patient.id).toBe(patient.id)
    await ok(desk(`${visit}/check-in`, "POST", { identityConfirmed: true }))
    const started = await ok<Appointment>(clinician(`${visit}/start`, "POST", {}))
    return { visit, path: `/api/encounters/${started.encounterId}` }
  }

  const gp = await start(doctorId, doctor, "09")
  const consent = (status: string) => doctor(`${gp.path}/recording/consent`, "PUT", { status, disclosureVersion: recordingDisclosureVersion })
  const medical = {
    kind: "medical", reason: "Synthetic review", history: "Prior history discussed",
    observations: { bloodPressure: "121 / 79" }, plan: "Agreed review", followUp: "Review observations", reviewBy: "2030-06-19",
  }
  expect((await consent("granted")).status).toBe(409)
  expect((await doctor(`${gp.path}/note`, "PUT", { revision: null, consultation: medical })).status).toBe(409)
  await ok(doctor(`${gp.path}/identity`, "POST", identity))
  await ok(consent("declined"))
  const grant = await ok<RecordingStatus>(consent("granted"))
  const audioPath = `${gp.path}/recording/${grant.consent!.id}`
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d])], { type: "audio/webm" })
  expect((await doctor(audioPath, "PUT", new Blob(["wrong format"], { type: "audio/webm" }))).status).toBe(422)
  const stored = await ok<RecordingStatus>(doctor(audioPath, "PUT", audio))
  expect(stored.savedAt).toBeTruthy()
  expect((await ok<RecordingStatus>(doctor(audioPath, "PUT", audio))).savedAt).toBe(stored.savedAt)
  expect(blobs).toBe(1)
  const playback = `${gp.path}/recording/file`
  const reply = await doctor(playback)
  expect(reply.headers.get("Content-Type")).toBe("audio/webm")
  expect(await reply.arrayBuffer()).toEqual(await audio.arrayBuffer())
  expect((await desk(playback)).status).toBe(403)
  expect((await dentist(playback)).status).toBe(403)
  expect((await ok<RecordingStatus>(consent("withdrawn"))).savedAt).toBeNull()
  expect(blobs).toBe(0)
  expect((await doctor(playback)).status).toBe(404)
  expect((await doctor(audioPath, "PUT", audio)).status).toBe(409)

  const draft = await ok<Note>(doctor(`${gp.path}/note`, "PUT", { revision: null, consultation: medical }))
  expect(draft.consultation?.observations).toEqual({ bloodPressure: "121/79" })
  expect((await doctor(`${gp.path}/note`, "PUT", { revision: draft.revision, text: "Legacy overwrite" })).status).toBe(409)
  await ok(doctor(`${gp.path}/note/sign`, "POST", { revision: draft.revision }))
  const charge = await ok<Charge>(doctor(`${gp.path}/charge`, "PUT", { revision: null, lines: [{ description: "Synthetic consult", amountCents: 0 }] }))
  await ok(doctor(`${gp.visit}/end`, "POST", {}))
  expect((await consent("granted")).status).toBe(409)
  await ok(desk(`${gp.path}/handover`, "POST", { revision: charge.revision, status: "exported" }))
  await ok(desk(`${gp.path}/handover`, "POST", { revision: charge.revision, status: "accepted", invoiceReference: "MOCK-CONSULT-1" }))
  await ok(desk(`${gp.visit}/close`, "POST", {}))

  const dental = await start(dentistId, dentist, "10")
  await ok(dentist(`${dental.path}/identity`, "POST", identity))
  const summary = await ok<Chart>(dentist(`/api/patients/${patient.id}/chart`))
  expect(summary.notes[0].consultation?.reviewBy).toBe("2030-06-19")
  expect(summary.notes[0].visitDate).toBe("2030-06-12")
  const dentalInput = { kind: "dental", reason: "Synthetic dental visit", dentalFindings: [{ tooth: "36", surfaces: ["Occlusal"], finding: "Documented finding." }] }
  expect((await dentist(`${dental.path}/note`, "PUT", {
    revision: null, consultation: { ...dentalInput, dentalFindings: [{ tooth: "39", surfaces: [], finding: "Invalid location" }] },
  })).status).toBe(422)
  const dentalDraft = await ok<Note>(dentist(`${dental.path}/note`, "PUT", { revision: null, consultation: dentalInput }))
  const signed = await ok<Note>(dentist(`${dental.path}/note/sign`, "POST", { revision: dentalDraft.revision }))
  const content = await (await dentist(`${dental.path}/note/export?revision=${signed.revision}&format=text`)).text()
  expect(content).toContain("Tooth 36 (Occlusal): Documented finding.")
  const exportPath = `/api/patients/${patient.id}/chart/export`
  const chart = await ok<{ signedNotes: Array<Note & { contentHashFormat: string }> }>(dentist(exportPath))
  expect(chart.signedNotes.find((note) => note.id === signed.id)?.contentHashFormat).toBe("consultation-v1")
  await db.query("UPDATE clinical_note_revision SET consultation=jsonb_set(consultation, '{dentalFindings,0,tooth}', to_jsonb($2::text)) WHERE id=$1", [signed.id, "37"])
  expect((await dentist(exportPath)).status).toBe(500)
}, 30000)

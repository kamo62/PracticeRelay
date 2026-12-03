import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Pool } from "pg"
import { PDFDocument } from "pdf-lib"
import type { Actor, Chart, ExpectedResult, Note, Report, SchemeRequest } from "../shared/api"
import { handleClinical } from "../server/clinical"
import { HttpError, type Context, type ReportStorage } from "../server/platform"

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres"

// Minimal canonical fixture of Sol-owned tables per shared/api-contract.md
const CANONICAL_OPERATIONS_FIXTURE_SQL = `
CREATE TABLE patient (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL REFERENCES practice(id),
  first_name text NOT NULL,
  last_name text NOT NULL,
  birth_date date NOT NULL,
  UNIQUE (practice_id, id)
);

CREATE TABLE appointment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL REFERENCES practice(id),
  starts_at timestamptz NOT NULL
);

CREATE TABLE encounter (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL REFERENCES practice(id),
  patient_id uuid NOT NULL,
  appointment_id uuid REFERENCES appointment(id),
  clinician_id text NOT NULL,
  UNIQUE (practice_id, id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, clinician_id) REFERENCES membership(practice_id, user_id)
);
`

class MemoryReportStorage implements ReportStorage {
  blobs = new Map<string, Uint8Array>()
  removedKeys: string[] = []
  failNextPutWith: Error | null = null

  async put(bytes: Uint8Array): Promise<string> {
    if (this.failNextPutWith) {
      const err = this.failNextPutWith
      this.failNextPutWith = null
      throw err
    }
    const key = `enc/${randomUUID()}`
    this.blobs.set(key, new Uint8Array(bytes))
    return key
  }

  async get(key: string): Promise<Uint8Array> {
    const found = this.blobs.get(key)
    if (!found) throw new Error("not found")
    return new Uint8Array(found)
  }

  async remove(key: string): Promise<void> {
    this.removedKeys.push(key)
    this.blobs.delete(key)
  }
}

function makeMinimalPdf(label: string): Uint8Array<ArrayBuffer> {
  const content = `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${label}\n%%EOF\n`
  return new Uint8Array(new TextEncoder().encode(content))
}

function makeMinimalPng(): Uint8Array<ArrayBuffer> {
  // Valid 8-byte PNG signature + 13-byte IHDR chunk + 0-byte IEND chunk
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ])
}

function makeMinimalJpeg(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9])
}

let adminPool: Pool
let pool: Pool
let testSchema: string
const storage = new MemoryReportStorage()

let practiceAId: string
let practiceBId: string
let patient1Id: string
let patient2Id: string
let patientUnassignedId: string
let patientBId: string
let encounter1Id: string
let encounter2Id: string
let encounterBId: string

let drA: Actor
let drB: Actor
let intakeA: Actor
let billingA: Actor
let senderA: Actor
let receptionA: Actor
let managerA: Actor
let drOther: Actor

async function callApi(
  actor: Actor,
  method: string,
  path: string,
  options?: { json?: unknown; form?: FormData },
): Promise<{ status: number; headers: Headers; body: unknown; rawBytes: Uint8Array; response?: Response }> {
  const url = `http://127.0.0.1:3000${path}`
  const init: RequestInit = { method }
  if (options?.json !== undefined) {
    init.headers = { "Content-Type": "application/json" }
    init.body = JSON.stringify(options.json)
  } else if (options?.form) {
    init.body = options.form
  }

  const req = new Request(url, init)
  const ctx: Context = { actor, db: pool, reports: storage }

  try {
    const res = await handleClinical(req, ctx)
    if (!res) {
      return {
        status: 404,
        headers: new Headers(),
        body: { code: "not_found", message: "Route not matched." },
        rawBytes: new Uint8Array(),
      }
    }
    const rawBytes = new Uint8Array(await res.arrayBuffer())
    const contentType = res.headers.get("content-type") ?? ""
    let body: unknown = rawBytes
    if (contentType.includes("application/json")) {
      body = JSON.parse(new TextDecoder().decode(rawBytes))
    } else if (contentType.includes("text/plain")) {
      body = new TextDecoder().decode(rawBytes)
    }
    return { status: res.status, headers: res.headers, body, rawBytes, response: res }
  } catch (error) {
    if (error instanceof HttpError) {
      return {
        status: error.status,
        headers: new Headers({ "Content-Type": "application/json" }),
        body: { code: error.code, message: error.message },
        rawBytes: new Uint8Array(),
      }
    }
    throw error
  }
}

beforeAll(async () => {
  testSchema = `clinical_test_${randomBytes(6).toString("hex")}`
  adminPool = new Pool({ connectionString: DATABASE_URL })
  await adminPool.query(`CREATE SCHEMA ${testSchema}`)

  pool = new Pool({
    connectionString: DATABASE_URL,
    options: `-c search_path=${testSchema},public`,
  })

  const root = resolve(import.meta.dir, "..")
  const platformSql = readFileSync(resolve(root, "db/migrations/001_platform.sql"), "utf8")
  const clinicalSql = readFileSync(resolve(root, "db/migrations/020_clinical.sql"), "utf8")

  await pool.query(platformSql)
  await pool.query(CANONICAL_OPERATIONS_FIXTURE_SQL)
  await pool.query(clinicalSql)
  await pool.query(readFileSync(resolve(root, "db/migrations/021_consultation_records.sql"), "utf8"))

  // Seed two synthetic practices
  const pA = await pool.query<{ id: string }>(
    "INSERT INTO practice (name) VALUES ('Rosebank Synthetic GP') RETURNING id",
  )
  const pB = await pool.query<{ id: string }>(
    "INSERT INTO practice (name) VALUES ('Sandton Other GP') RETURNING id",
  )
  practiceAId = pA.rows[0].id
  practiceBId = pB.rows[0].id

  const memberships: Array<[string, string, string, string[], boolean?]> = [
    [practiceAId, "user_dr_a", "Dr Thabo Mokoena", ["clinician"]],
    [practiceAId, "user_dr_b", "Dr Lerato Khumalo", ["clinician"]],
    [practiceAId, "user_intake_a", "Naledi Intake", ["intake"]],
    [practiceAId, "user_billing_a", "Sipho Billing", ["billing"]],
    [practiceAId, "user_sender_a", "Zanele Sender", ["sender"]],
    [practiceAId, "user_reception_a", "Bongi Reception", ["reception"]],
    [practiceAId, "user_manager_a", "Pieter Manager", ["manager"]],
    [practiceAId, "user_revoked_dr", "Dr Revoked", ["clinician"], true],
    [practiceBId, "user_dr_other", "Dr Other Practice", ["clinician"]],
  ]

  for (const [pracId, userId, name, roles, revoked] of memberships) {
    await pool.query(
      `INSERT INTO membership (practice_id, user_id, name, roles, revoked_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [pracId, userId, name, roles, revoked ? new Date().toISOString() : null],
    )
  }

  drA = {
    userId: "user_dr_a",
    name: "Dr Thabo Mokoena",
    email: "dr.a@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["clinician"],
  }
  drB = {
    userId: "user_dr_b",
    name: "Dr Lerato Khumalo",
    email: "dr.b@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["clinician"],
  }
  intakeA = {
    userId: "user_intake_a",
    name: "Naledi Intake",
    email: "intake@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["intake"],
  }
  billingA = {
    userId: "user_billing_a",
    name: "Sipho Billing",
    email: "billing@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["billing"],
  }
  senderA = {
    userId: "user_sender_a",
    name: "Zanele Sender",
    email: "sender@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["sender"],
  }
  receptionA = {
    userId: "user_reception_a",
    name: "Bongi Reception",
    email: "reception@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["reception"],
  }
  managerA = {
    userId: "user_manager_a",
    name: "Pieter Manager",
    email: "manager@example.test",
    practiceId: practiceAId,
    practiceName: "Rosebank Synthetic GP",
    roles: ["manager"],
  }
  drOther = {
    userId: "user_dr_other",
    name: "Dr Other Practice",
    email: "other@example.test",
    practiceId: practiceBId,
    practiceName: "Sandton Other GP",
    roles: ["clinician"],
  }

  // Seed patients (including two with identical names and different birth dates)
  patient1Id = (
    await pool.query<{ id: string }>(
      `INSERT INTO patient (practice_id, first_name, last_name, birth_date)
       VALUES ($1, 'Thabo', 'Ndlovu', '1982-04-15') RETURNING id`,
      [practiceAId],
    )
  ).rows[0].id
  patient2Id = (
    await pool.query<{ id: string }>(
      `INSERT INTO patient (practice_id, first_name, last_name, birth_date)
       VALUES ($1, 'Thabo', 'Ndlovu', '1995-09-20') RETURNING id`,
      [practiceAId],
    )
  ).rows[0].id
  patientUnassignedId = (
    await pool.query<{ id: string }>(
      `INSERT INTO patient (practice_id, first_name, last_name, birth_date)
       VALUES ($1, 'Nomsa', 'Dlamini', '1978-11-03') RETURNING id`,
      [practiceAId],
    )
  ).rows[0].id
  patientBId = (
    await pool.query<{ id: string }>(
      `INSERT INTO patient (practice_id, first_name, last_name, birth_date)
       VALUES ($1, 'Kagiso', 'Molefe', '1988-01-12') RETURNING id`,
      [practiceBId],
    )
  ).rows[0].id

  encounter1Id = (
    await pool.query<{ id: string }>(
      `INSERT INTO encounter (practice_id, patient_id, clinician_id)
       VALUES ($1, $2, 'user_dr_a') RETURNING id`,
      [practiceAId, patient1Id],
    )
  ).rows[0].id
  encounter2Id = (
    await pool.query<{ id: string }>(
      `INSERT INTO encounter (practice_id, patient_id, clinician_id)
       VALUES ($1, $2, 'user_dr_b') RETURNING id`,
      [practiceAId, patient2Id],
    )
  ).rows[0].id
  encounterBId = (
    await pool.query<{ id: string }>(
      `INSERT INTO encounter (practice_id, patient_id, clinician_id)
       VALUES ($1, $2, 'user_dr_other') RETURNING id`,
      [practiceBId, patientBId],
    )
  ).rows[0].id
})

afterAll(async () => {
  if (pool) await pool.end()
  if (adminPool) {
    if (testSchema) await adminPool.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`)
    await adminPool.end()
  }
})

describe("Clinical backend MVP1", () => {
  test("malformed IDs return graceful 400 errors and non-clinical routes pass through", async () => {
    const badChart = await callApi(drA, "GET", "/api/patients/not-a-uuid/chart")
    expect(badChart.status).toBe(400)
    expect((badChart.body as { code: string }).code).toBe("invalid_id")

    const badNote = await callApi(drA, "GET", "/api/encounters/bad-id/note")
    expect(badNote.status).toBe(400)
    expect((badNote.body as { code: string }).code).toBe("invalid_id")

    const badReport = await callApi(drA, "GET", "/api/reports/12345/file")
    expect(badReport.status).toBe(400)

    // Operations routes should return undefined from handleClinical
    const opsReq = new Request("http://127.0.0.1:3000/api/day?date=2026-12-02")
    const passthrough = await handleClinical(opsReq, { actor: drA, db: pool, reports: storage })
    expect(passthrough).toBeUndefined()
  })

  test("chart access enforces practice isolation, clinical role, and patient assignment with audit", async () => {
    // Authorised clinician (drA assigned to encounter1 for patient1) succeeds
    const ok = await callApi(drA, "GET", `/api/patients/${patient1Id}/chart`)
    expect(ok.status).toBe(200)
    const chart = ok.body as Chart
    expect(chart.patient.id).toBe(patient1Id)
    expect(chart.patient.birthDate).toBe("1982-04-15")
    expect(chart.allergies).toEqual({ status: "unknown", items: [] })

    // Unassigned clinician in same practice is denied
    const wrongDoc = await callApi(drB, "GET", `/api/patients/${patient1Id}/chart`)
    expect(wrongDoc.status).toBe(403)

    // Non-clinical roles are denied
    expect((await callApi(receptionA, "GET", `/api/patients/${patient1Id}/chart`)).status).toBe(403)
    expect((await callApi(billingA, "GET", `/api/patients/${patient1Id}/chart`)).status).toBe(403)
    expect((await callApi(managerA, "GET", `/api/patients/${patient1Id}/chart`)).status).toBe(403)
    expect((await callApi(intakeA, "GET", `/api/patients/${patient1Id}/chart`)).status).toBe(403)

    // Cross-practice clinician is denied without leaking existence
    const crossTenant = await callApi(drOther, "GET", `/api/patients/${patient1Id}/chart`)
    expect(crossTenant.status).toBe(404)

    // Verify denials were audited
    const denials = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_event
        WHERE practice_id = $1 AND action = 'access.denied' AND resource_id = $2`,
      [practiceAId, patient1Id],
    )
    expect(Number(denials.rows[0].count)).toBeGreaterThanOrEqual(5)
  })

  test("wrong-chart identity check, stale revision signing, amendments, filing recovery, and PDF/text export", async () => {
    const draftInput = { revision: null, text: "Subjective: Persistent cough for 5 days." }
    const beforeIdentity = await callApi(drA, "PUT", `/api/encounters/${encounter1Id}/note`, { json: draftInput })
    expect(beforeIdentity.status).toBe(409)
    expect((beforeIdentity.body as { code: string }).code).toBe("identity_not_confirmed")

    // Another clinician cannot read or edit drA's encounter draft
    expect((await callApi(drB, "GET", `/api/encounters/${encounter1Id}/note`)).status).toBe(403)
    expect(
      (
        await callApi(drB, "PUT", `/api/encounters/${encounter1Id}/note`, {
          json: { revision: 1, text: "Unauthorised edit" },
        })
      ).status,
    ).toBe(403)

    // Unsigned draft must NOT appear in longitudinal chart
    const chartBeforeSign = (await callApi(drA, "GET", `/api/patients/${patient1Id}/chart`)).body as Chart
    expect(chartBeforeSign.notes).toHaveLength(0)

    // Signing before identity confirmation fails
    const signBeforeId = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/note/sign`, {
      json: { revision: 1 },
    })
    expect(signBeforeId.status).toBe(409)
    expect((signBeforeId.body as { code: string }).code).toBe("identity_not_confirmed")

    // Confirming with similar-name patient2's DOB (wrong chart!) fails with 409 identity_mismatch
    const wrongId = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/identity`, {
      json: { firstName: "Thabo", lastName: "Ndlovu", birthDate: "1995-09-20" },
    })
    expect(wrongId.status).toBe(409)
    expect((wrongId.body as { code: string }).code).toBe("identity_mismatch")

    // Confirming with correct patient1 identifiers succeeds
    const okId = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/identity`, {
      json: { firstName: "  thabo ", lastName: "NDLOVU", birthDate: "1982-04-15" },
    })
    expect(okId.status).toBe(200)
    expect(okId.body).toEqual({ confirmed: true })

    const draft1Res = await callApi(drA, "PUT", `/api/encounters/${encounter1Id}/note`, { json: draftInput })
    expect(draft1Res.status).toBe(200)
    expect(draft1Res.body as Note).toMatchObject({ revision: 1, status: "draft", filingStatus: null })

    // Edit draft -> advances revision to 2
    const draft2Res = await callApi(drA, "PUT", `/api/encounters/${encounter1Id}/note`, {
      json: {
        revision: 1,
        text: "Subjective: Persistent cough for 5 days.\nAssessment: Acute bronchitis.\nPlan: Supportive care, review in 1 week.",
      },
    })
    expect(draft2Res.status).toBe(200)
    expect((draft2Res.body as Note).revision).toBe(2)

    // Attempting to sign STALE revision 1 is rejected
    const staleSign = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/note/sign`, {
      json: { revision: 1 },
    })
    expect(staleSign.status).toBe(409)
    expect((staleSign.body as { code: string }).code).toBe("stale_revision")

    // Unsigned draft cannot be exported
    const exportDraft = await callApi(
      drA,
      "GET",
      `/api/encounters/${encounter1Id}/note/export?revision=2&format=text`,
    )
    expect(exportDraft.status).toBe(409)
    expect((exportDraft.body as { code: string }).code).toBe("unsigned_note")

    // Sign exact revision 2
    const signed2Res = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/note/sign`, {
      json: { revision: 2 },
    })
    expect(signed2Res.status).toBe(200)
    const signed2 = signed2Res.body as Note
    expect(signed2.status).toBe("signed")
    expect(signed2.revision).toBe(2)
    expect(signed2.signedBy).toBe("Dr Thabo Mokoena")
    expect(signed2.filingStatus).toBe("pending")

    // Filing failure stays visible, then clinician confirms recovery while note stays immutable
    const filingFail = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/note/filing`, {
      json: { revision: 2, status: "failed", reason: "External chart timeout" },
    })
    expect(filingFail.status).toBe(200)
    expect((filingFail.body as Note).filingStatus).toBe("failed")

    const filingRecover = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/note/filing`, {
      json: { revision: 2, status: "confirmed", reason: "Verified filed in PracticeRelay chart" },
    })
    expect(filingRecover.status).toBe(200)
    expect((filingRecover.body as Note).filingStatus).toBe("confirmed")
    expect((filingRecover.body as Note).text).toBe(signed2.text)

    // Amending signed note without amendmentReason is rejected
    const amendNoReason = await callApi(drA, "PUT", `/api/encounters/${encounter1Id}/note`, {
      json: { revision: 2, text: "Amended text" },
    })
    expect(amendNoReason.status).toBe(422)
    expect((amendNoReason.body as { code: string }).code).toBe("amendment_reason_required")

    // Create amendment draft rev 3 with reason; original signed rev 2 remains immutable
    const amendDraftRes = await callApi(drA, "PUT", `/api/encounters/${encounter1Id}/note`, {
      json: {
        revision: 2,
        text: `${signed2.text}\nAddendum: No drug allergies reported.`,
        amendmentReason: "Recorded allergy negative finding discussed during consult",
      },
    })
    expect(amendDraftRes.status).toBe(200)
    const amendDraft = amendDraftRes.body as Note
    expect(amendDraft.revision).toBe(3)
    expect(amendDraft.status).toBe("draft")
    expect(amendDraft.amendmentReason).toBe("Recorded allergy negative finding discussed during consult")

    // Sign amendment rev 3
    const signed3Res = await callApi(drA, "POST", `/api/encounters/${encounter1Id}/note/sign`, {
      json: { revision: 3 },
    })
    expect(signed3Res.status).toBe(200)
    expect((signed3Res.body as Note).status).toBe("signed")

    // Update clinical summary with allergy invariant validation
    const badAllergies = await callApi(drA, "PUT", `/api/patients/${patient1Id}/summary`, {
      json: {
        conditions: ["Hypertension"],
        medicines: ["Amlodipine 5mg daily"],
        allergies: { status: "none", items: ["Penicillin"] },
        summarySource: "Patient verbal history & prior script",
      },
    })
    expect(badAllergies.status).toBe(422)

    const okSummary = await callApi(drA, "PUT", `/api/patients/${patient1Id}/summary`, {
      json: {
        conditions: ["Hypertension"],
        medicines: ["Amlodipine 5mg daily"],
        allergies: { status: "none", items: [] },
        summarySource: "Patient verbal history verified by Dr Mokoena",
      },
    })
    expect(okSummary.status).toBe(200)
    const updatedChart = okSummary.body as Chart
    expect(updatedChart.summarySource).toBe("Patient verbal history verified by Dr Mokoena")
    expect(updatedChart.summaryVerifiedAt).toBeTruthy()
    expect(updatedChart.notes).toHaveLength(2) // Both rev 3 and rev 2 preserved!

    // Export rev 2 as plain text and rev 3 as valid PDF
    const textExport = await callApi(
      drA,
      "GET",
      `/api/encounters/${encounter1Id}/note/export?revision=2&format=text`,
    )
    expect(textExport.status).toBe(200)
    expect(textExport.headers.get("content-type")).toContain("text/plain")
    expect(String(textExport.body)).toContain(encounter1Id)
    expect(String(textExport.body)).toContain("Revision: 2")

    const pdfExport = await callApi(
      drA,
      "GET",
      `/api/encounters/${encounter1Id}/note/export?revision=3&format=pdf`,
    )
    expect(pdfExport.status).toBe(200)
    expect(pdfExport.headers.get("content-type")).toBe("application/pdf")
    const parsedPdf = await PDFDocument.load(pdfExport.rawBytes)
    expect(parsedPdf.getPageCount()).toBeGreaterThanOrEqual(1)
  })

  test("private reports boundary validation, unmatched filing, corrected report reopening, MRI ref, and expected results", async () => {
    // 1. Reject spoofed HTML disguised as PDF
    const spoofForm = new FormData()
    spoofForm.set("file", new Blob(["<html><script>alert(1)</script></html>"], { type: "application/pdf" }), "bad.pdf")
    spoofForm.set("title", "Fake PDF")
    spoofForm.set("source", "Unknown")
    spoofForm.set("reportDate", "2026-12-01")
    const spoofRes = await callApi(intakeA, "POST", "/api/reports", { form: spoofForm })
    expect(spoofRes.status).toBe(422)
    expect((spoofRes.body as { code: string }).code).toBe("unsupported_file_type")

    // 2. Reject MIME mismatch (PNG bytes declared as application/pdf)
    const mismatchForm = new FormData()
    mismatchForm.set("file", new Blob([makeMinimalPng()], { type: "application/pdf" }), "scan.pdf")
    mismatchForm.set("title", "Mismatch")
    mismatchForm.set("source", "Lab")
    mismatchForm.set("reportDate", "2026-12-01")
    const mismatchRes = await callApi(intakeA, "POST", "/api/reports", { form: mismatchForm })
    expect(mismatchRes.status).toBe(422)
    expect((mismatchRes.body as { code: string }).code).toBe("mime_mismatch")

    // 3. Reject imaging URL with embedded token / credentials or missing studyReference
    const tokenUrlForm = new FormData()
    tokenUrlForm.set("file", new Blob([makeMinimalPdf("MRI")], { type: "application/pdf" }), "mri.pdf")
    tokenUrlForm.set("title", "Lumbar Spine MRI")
    tokenUrlForm.set("source", "SCP Radiology")
    tokenUrlForm.set("reportDate", "2026-12-01")
    tokenUrlForm.set("studyReference", "ACC-2026-991")
    tokenUrlForm.set("siteUrl", "https://pacs.example.za/study?token=secret123")
    expect((await callApi(intakeA, "POST", "/api/reports", { form: tokenUrlForm })).status).toBe(422)

    // 4. Encounter belonging to patient2 cannot be linked to patient1, and storage orphan is cleaned up
    const removedBefore = storage.removedKeys.length
    const badEncForm = new FormData()
    badEncForm.set("file", new Blob([makeMinimalPdf("FBC")], { type: "application/pdf" }), "fbc.pdf")
    badEncForm.set("title", "FBC")
    badEncForm.set("source", "Ampath")
    badEncForm.set("reportDate", "2026-12-01")
    badEncForm.set("patientId", patient1Id)
    badEncForm.set("encounterId", encounter2Id)
    const badEncRes = await callApi(intakeA, "POST", "/api/reports", { form: badEncForm })
    expect(badEncRes.status).toBe(409)
    expect((badEncRes.body as { code: string }).code).toBe("encounter_patient_mismatch")
    expect(storage.removedKeys.length).toBe(removedBefore + 1)

    // 5. Malware scanner rejection from main storage leaves zero DB rows
    storage.failNextPutWith = new HttpError(422, "malware_detected", "File failed malware scan.")
    const scanFailForm = new FormData()
    scanFailForm.set("file", new Blob([makeMinimalPdf("Suspicious")], { type: "application/pdf" }), "lab.pdf")
    scanFailForm.set("title", "Quarantined Lab")
    scanFailForm.set("source", "Ampath")
    scanFailForm.set("reportDate", "2026-12-01")
    const scanFailRes = await callApi(intakeA, "POST", "/api/reports", { form: scanFailForm })
    expect(scanFailRes.status).toBe(422)
    expect((scanFailRes.body as { code: string }).code).toBe("malware_detected")

    // 6. Upload unmatched PNG report via intake -> match & assign to drA -> review -> upload corrected PDF -> verify original preserved & review reopened
    const rev1Bytes = makeMinimalPng()
    const unmatchedForm = new FormData()
    unmatchedForm.set("file", new Blob([rev1Bytes], { type: "image/png" }), "fbc-scan.png")
    unmatchedForm.set("title", "Full Blood Count")
    unmatchedForm.set("source", "Ampath Pathology")
    unmatchedForm.set("reportDate", "2026-12-01")
    const upload1Res = await callApi(intakeA, "POST", "/api/reports", { form: unmatchedForm })
    expect(upload1Res.status).toBe(201)
    const report1 = upload1Res.body as Report
    expect(report1.status).toBe("unmatched")
    expect(report1.patientId).toBeNull()
    expect(report1.revision).toBe(1)

    // Intake can inspect unmatched file to verify identity before filing
    const unmatchedDl = await callApi(intakeA, "GET", `/api/reports/${report1.id}/file?revision=1`)
    expect(unmatchedDl.status).toBe(200)
    expect(unmatchedDl.rawBytes).toEqual(rev1Bytes)

    // File unmatched report to patient1 & assign drA
    const filedRes = await callApi(intakeA, "POST", `/api/reports/${report1.id}/file`, {
      json: {
        patientId: patient1Id,
        encounterId: encounter1Id,
        assigneeId: drA.userId,
        dueAt: "2026-12-03T15:00:00Z",
        revision: 1,
      },
    })
    expect(filedRes.status).toBe(200)
    expect((filedRes.body as Report).status).toBe("awaiting_review")

    // Once filed, intake, unassigned drB, reception, billing, and cross-practice drOther CANNOT download the clinical file
    expect((await callApi(intakeA, "GET", `/api/reports/${report1.id}/file?revision=1`)).status).toBe(403)
    expect((await callApi(drB, "GET", `/api/reports/${report1.id}/file?revision=1`)).status).toBe(403)
    expect((await callApi(receptionA, "GET", `/api/reports/${report1.id}/file?revision=1`)).status).toBe(403)
    expect((await callApi(billingA, "GET", `/api/reports/${report1.id}/file?revision=1`)).status).toBe(403)
    expect((await callApi(drOther, "GET", `/api/reports/${report1.id}/file?revision=1`)).status).toBe(404)

    // drA reviews rev 1 with explicit no-action
    const review1Res = await callApi(drA, "POST", `/api/reports/${report1.id}/review`, {
      json: { revision: 1, action: "No action required - values within reference range" },
    })
    expect(review1Res.status).toBe(200)
    expect((review1Res.body as Report).status).toBe("reviewed")

    // Intake sees receipt/filing metadata only (review action redacted, expected empty)
    const intakeList = (await callApi(intakeA, "GET", "/api/reports")).body as {
      reports: Report[]
      expected: ExpectedResult[]
    }
    const intakeSeen = intakeList.reports.find((r) => r.id === report1.id)
    expect(intakeSeen?.status).toBe("reviewed")
    expect(intakeSeen?.action).toBeNull()
    expect(intakeList.expected).toEqual([])

    // Upload a CORRECTED report (rev 2, PDF, critical=true): preserves rev 1 bytes and reopens review!
    const rev2Bytes = makeMinimalPdf("Corrected FBC - Critical K+ 6.2")
    const correctForm = new FormData()
    correctForm.set("file", new Blob([rev2Bytes], { type: "application/pdf" }), "fbc-corrected.pdf")
    correctForm.set("title", "Full Blood Count (Corrected)")
    correctForm.set("source", "Ampath Pathology")
    correctForm.set("reportDate", "2026-12-02")
    correctForm.set("replacesId", report1.id)
    correctForm.set("revision", "1")
    correctForm.set("critical", "true")
    const correctedRes = await callApi(intakeA, "POST", "/api/reports", { form: correctForm })
    expect(correctedRes.status).toBe(201)
    const corrected = correctedRes.body as Report
    expect(corrected.id).toBe(report1.id)
    expect(corrected.revision).toBe(2)
    expect(corrected.status).toBe("awaiting_review")
    expect(corrected.critical).toBe(true)
    expect(corrected.action).toBeNull()

    // Both rev 1 original PNG bytes and rev 2 corrected PDF bytes are intact and downloadable by drA
    const dl1 = await callApi(drA, "GET", `/api/reports/${report1.id}/file?revision=1`)
    expect(dl1.status).toBe(200)
    expect(dl1.headers.get("content-type")).toBe("image/png")
    expect(dl1.rawBytes).toEqual(rev1Bytes)

    const dl2 = await callApi(drA, "GET", `/api/reports/${report1.id}/file?revision=2`)
    expect(dl2.status).toBe(200)
    expect(dl2.headers.get("content-type")).toBe("application/pdf")
    expect(dl2.rawBytes).toEqual(rev2Bytes)

    // Reviewing stale revision 1 fails with 409 stale_revision
    const staleReview = await callApi(drA, "POST", `/api/reports/${report1.id}/review`, {
      json: { revision: 1, action: "Stale review" },
    })
    expect(staleReview.status).toBe(409)
    expect((staleReview.body as { code: string }).code).toBe("stale_revision")

    // Review rev 2 with follow-up, then complete follow-up
    const review2Res = await callApi(drA, "POST", `/api/reports/${report1.id}/review`, {
      json: {
        revision: 2,
        action: "Contacted patient urgently; repeat potassium ordered",
        followUp: "Confirm repeat potassium result",
        followUpDueAt: "2026-12-04T10:00:00Z",
      },
    })
    expect(review2Res.status).toBe(200)
    expect((review2Res.body as Report).status).toBe("reviewed")
    expect((review2Res.body as Report).followUpCompletedAt).toBeNull()

    const fuRes = await callApi(drA, "POST", `/api/reports/${report1.id}/follow-up`, {
      json: { revision: 2 },
    })
    expect(fuRes.status).toBe(200)
    expect((fuRes.body as Report).followUpCompletedAt).toBeTruthy()

    // Upload MRI report (JPEG) with study reference & approved HTTPS portal URL, then test covering-clinician handover
    const mriForm = new FormData()
    mriForm.set("file", new Blob([makeMinimalJpeg()], { type: "image/jpeg" }), "mri-report.jpg")
    mriForm.set("title", "Lumbar Spine MRI Report")
    mriForm.set("source", "SCP Radiology")
    mriForm.set("reportDate", "2026-12-02")
    mriForm.set("patientId", patient1Id)
    mriForm.set("assigneeId", drA.userId)
    mriForm.set("studyReference", "SCP-MRI-2026-4412")
    mriForm.set("siteUrl", "https://portal.scpradiology.example.za/studies")
    const mriRes = await callApi(drA, "POST", "/api/reports", { form: mriForm })
    expect(mriRes.status).toBe(201)
    const mriReport = mriRes.body as Report
    expect(mriReport.studyReference).toBe("SCP-MRI-2026-4412")
    expect(mriReport.siteUrl).toBe("https://portal.scpradiology.example.za/studies")

    // drA hands MRI report to covering clinician drB, who can now review it
    const reassignRes = await callApi(drA, "POST", `/api/reports/${mriReport.id}/file`, {
      json: {
        patientId: patient1Id,
        assigneeId: drB.userId,
        dueAt: "2026-12-04T15:00:00Z",
        revision: 1,
      },
    })
    expect(reassignRes.status).toBe(200)
    expect((reassignRes.body as Report).assigneeId).toBe(drB.userId)

    const drBReview = await callApi(drB, "POST", `/api/reports/${mriReport.id}/review`, {
      json: { revision: 1, action: "Reviewed MRI report and study reference; conservative physio" },
    })
    expect(drBReview.status).toBe(200)

    // Expected result tracking & wrong-patient match prevention
    const expRes = await callApi(drA, "POST", "/api/results/expected", {
      json: {
        patientId: patient1Id,
        test: "Repeat Potassium",
        dueAt: "2026-12-04T15:00:00Z",
        assigneeId: drA.userId,
      },
    })
    expect(expRes.status).toBe(201)
    const expected = expRes.body as ExpectedResult

    // Upload a report for patient2 and verify matching patient2's report to patient1's expected result fails
    const p2Form = new FormData()
    p2Form.set("file", new Blob([makeMinimalPdf("Patient2 Lab")], { type: "application/pdf" }), "p2.pdf")
    p2Form.set("title", "Patient 2 TSH")
    p2Form.set("source", "Lancet")
    p2Form.set("reportDate", "2026-12-02")
    p2Form.set("patientId", patient2Id)
    p2Form.set("assigneeId", drB.userId)
    const p2Report = (await callApi(intakeA, "POST", "/api/reports", { form: p2Form })).body as Report

    const badMatch = await callApi(drA, "PATCH", `/api/results/expected/${expected.id}`, {
      json: { reportId: p2Report.id },
    })
    expect(badMatch.status).toBe(409)
    expect((badMatch.body as { code: string }).code).toBe("report_patient_mismatch")

    const okMatch = await callApi(drA, "PATCH", `/api/results/expected/${expected.id}`, {
      json: { reportId: report1.id },
    })
    expect(okMatch.status).toBe(200)
    expect((okMatch.body as ExpectedResult).reportId).toBe(report1.id)
  })

  test("bounded synthetic scheme response: verified recipient, exact approved attachment, recipient change invalidation, uncertain delivery & distinct receipt/decision", async () => {
    // Find patient1's FBC report (which has revisions 1 and 2) and patient2's report
    const drAList = (await callApi(drA, "GET", "/api/reports")).body as { reports: Report[] }
    const fbcReport = drAList.reports.find((r) => r.title.includes("Full Blood Count"))!
    expect(fbcReport).toBeTruthy()
    expect(fbcReport.revision).toBe(2)

    const drBList = (await callApi(drB, "GET", "/api/reports")).body as { reports: Report[] }
    const p2Report = drBList.reports.find((r) => r.patientId === patient2Id)!
    expect(p2Report).toBeTruthy()

    // 1. Billing creates scheme request; reception cannot list or create scheme requests
    expect((await callApi(receptionA, "GET", "/api/scheme")).status).toBe(403)
    const createdRes = await callApi(billingA, "POST", "/api/scheme", {
      json: {
        patientId: patient1Id,
        reference: "GEMS-CLM-2026-771",
        title: "Clinical motivation required for urgent electrolyte workup",
        category: "claim",
        recipient: "GEMS Mock Claims Desk",
        dueAt: "2026-12-06T15:00:00Z",
      },
    })
    expect(createdRes.status).toBe(201)
    const req1 = createdRes.body as SchemeRequest
    expect(req1.state).toBe("received")
    expect(req1.response).toBeUndefined()

    // 2. Verify request and assign drA
    const verifyRes = await callApi(billingA, "POST", `/api/scheme/${req1.id}/verify`, {
      json: {
        verified: true,
        clinicianId: drA.userId,
        recipient: "GEMS Mock Claims Desk",
      },
    })
    expect(verifyRes.status).toBe(200)
    expect((verifyRes.body as SchemeRequest).state).toBe("verified")

    // 3. drA cannot attach patient2's report to patient1's scheme request!
    const crossPatientAttach = await callApi(drA, "PUT", `/api/scheme/${req1.id}/response`, {
      json: {
        revision: null,
        body: "Motivation with wrong patient report",
        reportId: p2Report.id,
        reportRevision: 1,
      },
    })
    expect(crossPatientAttach.status).toBe(409)
    expect((crossPatientAttach.body as { code: string }).code).toBe("attachment_patient_mismatch")

    // 4. drA drafts response attaching exact report revision 1
    const draftResp = await callApi(drA, "PUT", `/api/scheme/${req1.id}/response`, {
      json: {
        revision: null,
        body: "Patient presented with acute symptoms warranting FBC and potassium workup.",
        reportId: fbcReport.id,
        reportRevision: 1,
        authority: "Written patient disclosure consent signed 2026-12-02",
      },
    })
    expect(draftResp.status).toBe(200)
    expect((draftResp.body as SchemeRequest).state).toBe("awaiting_approval")
    expect((draftResp.body as SchemeRequest).response?.revision).toBe(1)

    // 5. Before approval: billing cannot see response, sender cannot see unapproved draft, sender cannot download report, sender cannot send!
    const billingQueue = (await callApi(billingA, "GET", "/api/scheme")).body as {
      requests: SchemeRequest[]
    }
    expect(billingQueue.requests.find((r) => r.id === req1.id)?.response).toBeUndefined()

    const senderQueueBefore = (await callApi(senderA, "GET", "/api/scheme")).body as {
      requests: SchemeRequest[]
    }
    expect(senderQueueBefore.requests.find((r) => r.id === req1.id)?.response).toBeUndefined()

    expect((await callApi(senderA, "GET", `/api/reports/${fbcReport.id}/file?revision=1`)).status).toBe(403)

    const unapprovedSend = await callApi(senderA, "POST", `/api/scheme/${req1.id}/send`, {
      json: { revision: 1, outcome: "sent" },
    })
    expect(unapprovedSend.status).toBe(409)
    expect((unapprovedSend.body as { code: string }).code).toBe("not_approved")

    // 6. drA approves exact revision 1
    const approved1 = await callApi(drA, "POST", `/api/scheme/${req1.id}/approve`, {
      json: { revision: 1 },
    })
    expect(approved1.status).toBe(200)
    expect((approved1.body as SchemeRequest).state).toBe("ready")
    expect((approved1.body as SchemeRequest).response?.approvedAt).toBeTruthy()

    // 7. Sender now sees approved package and can download exact approved rev 1 ONLY (rev 2 remains denied!)
    const senderQueueAfter = (await callApi(senderA, "GET", "/api/scheme")).body as {
      requests: SchemeRequest[]
    }
    expect(senderQueueAfter.requests.find((r) => r.id === req1.id)?.response?.revision).toBe(1)
    expect((await callApi(senderA, "GET", `/api/reports/${fbcReport.id}/file?revision=1`)).status).toBe(200)
    expect((await callApi(senderA, "GET", `/api/reports/${fbcReport.id}/file?revision=2`)).status).toBe(403)

    // Billing-only STILL does NOT see clinical response content even after approval
    const billingQueueAfter = (await callApi(billingA, "GET", "/api/scheme")).body as {
      requests: SchemeRequest[]
    }
    expect(billingQueueAfter.requests.find((r) => r.id === req1.id)?.response).toBeUndefined()

    // 8. Changing verified recipient INVALIDATES approval and revokes sender access to attachment!
    const changedRecip = await callApi(senderA, "POST", `/api/scheme/${req1.id}/verify`, {
      json: {
        verified: true,
        clinicianId: drA.userId,
        recipient: "GEMS Mock Medical Advisor Desk",
      },
    })
    expect(changedRecip.status).toBe(200)
    expect((changedRecip.body as SchemeRequest).state).toBe("awaiting_approval")
    expect((changedRecip.body as SchemeRequest).recipient).toBe("GEMS Mock Medical Advisor Desk")

    // Old rev 1 cannot be sent and sender can no longer download rev 1
    expect(
      (
        await callApi(senderA, "POST", `/api/scheme/${req1.id}/send`, {
          json: { revision: 1, outcome: "sent" },
        })
      ).status,
    ).toBe(409)
    expect((await callApi(senderA, "GET", `/api/reports/${fbcReport.id}/file?revision=1`)).status).toBe(403)

    // drA re-approves rev 2 for the updated recipient
    const approved2 = await callApi(drA, "POST", `/api/scheme/${req1.id}/approve`, {
      json: { revision: 2 },
    })
    expect(approved2.status).toBe(200)
    expect((approved2.body as SchemeRequest).state).toBe("ready")
    expect((approved2.body as SchemeRequest).response?.recipient).toBe("GEMS Mock Medical Advisor Desk")

    // Billing-only cannot send (requires sender role)
    expect(
      (
        await callApi(billingA, "POST", `/api/scheme/${req1.id}/send`, {
          json: { revision: 2, outcome: "sent" },
        })
      ).status,
    ).toBe(403)

    // 9. Uncertain delivery blocks immediate retry and blocks decision without receipt
    const uncertainSend = await callApi(senderA, "POST", `/api/scheme/${req1.id}/send`, {
      json: { revision: 2, outcome: "uncertain" },
    })
    expect(uncertainSend.status).toBe(200)
    expect((uncertainSend.body as SchemeRequest).state).toBe("uncertain")

    const blockedRetry = await callApi(senderA, "POST", `/api/scheme/${req1.id}/send`, {
      json: { revision: 2, outcome: "sent" },
    })
    expect(blockedRetry.status).toBe(409)
    expect((blockedRetry.body as { code: string }).code).toBe("uncertain_delivery_pending")

    const blockedDecision = await callApi(senderA, "POST", `/api/scheme/${req1.id}/reconcile`, {
      json: { revision: 2, decision: "Approved" },
    })
    expect(blockedDecision.status).toBe(409)
    expect((blockedDecision.body as { code: string }).code).toBe("receipt_required")

    // 10. Reconcile uncertain delivery as not delivered (reopen -> ready), then retry send
    const reconciledUncertain = await callApi(senderA, "POST", `/api/scheme/${req1.id}/reconcile`, {
      json: { revision: 2, reopen: true },
    })
    expect(reconciledUncertain.status).toBe(200)
    expect((reconciledUncertain.body as SchemeRequest).state).toBe("ready")

    const sentOk = await callApi(senderA, "POST", `/api/scheme/${req1.id}/send`, {
      json: { revision: 2, outcome: "sent" },
    })
    expect(sentOk.status).toBe(200)
    expect((sentOk.body as SchemeRequest).state).toBe("sent")

    // 11. Record receipt acknowledgement and funding decision as distinct events
    const ackRes = await callApi(senderA, "POST", `/api/scheme/${req1.id}/reconcile`, {
      json: { revision: 2, receiptReference: "MOCK-GEMS-ACK-2026-009" },
    })
    expect(ackRes.status).toBe(200)
    const acked = ackRes.body as SchemeRequest
    expect(acked.state).toBe("acknowledged")
    expect(acked.receiptReference).toBe("MOCK-GEMS-ACK-2026-009")
    expect(acked.decision).toBeNull()

    const decisionRes = await callApi(billingA, "POST", `/api/scheme/${req1.id}/reconcile`, {
      json: { revision: 2, decision: "Partial funding approved - R640 paid" },
    })
    expect(decisionRes.status).toBe(200)
    const resolved = decisionRes.body as SchemeRequest
    expect(resolved.state).toBe("resolved")
    expect(resolved.receiptReference).toBe("MOCK-GEMS-ACK-2026-009")
    expect(resolved.decision).toBe("Partial funding approved - R640 paid")
    expect(resolved.response).toBeUndefined() // billing-only still cannot see clinical body

    // 12. Further request from scheme reopens case for a fresh response revision
    const reopenRes = await callApi(senderA, "POST", `/api/scheme/${req1.id}/reconcile`, {
      json: { revision: 2, reopen: true, decision: "Returned: corrected FBC rev 2 requested" },
    })
    expect(reopenRes.status).toBe(200)
    expect((reopenRes.body as SchemeRequest).state).toBe("awaiting_approval")
    expect(
      (
        await callApi(senderA, "POST", `/api/scheme/${req1.id}/send`, {
          json: { revision: 2, outcome: "sent" },
        })
      ).status,
    ).toBe(409)
  })

  test("audited chart export verifies manifest, provenance, original integrity, and excludes unsigned drafts", async () => {
    // Create an unsigned amendment draft (rev 4) on encounter1 to prove unsigned drafts are excluded from chart export
    const draft4 = await callApi(drA, "PUT", `/api/encounters/${encounter1Id}/note`, {
      json: {
        revision: 3,
        text: "UNSIGNED DRAFT SHOULD NEVER APPEAR IN CHART EXPORT",
        amendmentReason: "Work in progress",
      },
    })
    expect(draft4.status).toBe(200)
    expect((draft4.body as Note).status).toBe("draft")

    // Unauthorised roles cannot export chart
    expect((await callApi(billingA, "GET", `/api/patients/${patient1Id}/chart/export`)).status).toBe(403)
    expect((await callApi(drOther, "GET", `/api/patients/${patient1Id}/chart/export`)).status).toBe(404)

    const exportRes = await callApi(drA, "GET", `/api/patients/${patient1Id}/chart/export`)
    expect(exportRes.status).toBe(200)
    expect(exportRes.headers.get("content-type")).toContain("application/json")

    const doc = exportRes.body as {
      schemaVersion: string
      patient: { id: string }
      signedNotes: Array<{ revision: number; text: string; sha256: string; integrityVerified: boolean }>
      reports: Array<{ reportId: string; revisions: Array<{ revision: number; sha256: string; integrityVerified: boolean }> }>
      disclosures: Array<{ requestId: string; revision: number }>
      manifest: { signedNoteCount: number; reportRevisionCount: number; manifestSha256: string }
    }

    expect(doc.schemaVersion).toBe("1.0")
    expect(doc.patient.id).toBe(patient1Id)
    expect(doc.signedNotes.map((n) => n.revision)).toEqual([2, 3])
    expect(doc.signedNotes.every((n) => n.integrityVerified)).toBe(true)
    expect(JSON.stringify(doc)).not.toContain("UNSIGNED DRAFT SHOULD NEVER APPEAR")

    // Both rev 1 and rev 2 of the FBC report are present with verified original integrity
    const fbcExport = doc.reports.find((r) => r.revisions.length === 2)
    expect(fbcExport).toBeTruthy()
    expect(fbcExport?.revisions.map((r) => r.revision)).toEqual([1, 2])
    expect(fbcExport?.revisions.every((r) => r.integrityVerified)).toBe(true)
    expect(doc.disclosures.length).toBeGreaterThanOrEqual(1)
    expect(doc.manifest.signedNoteCount).toBe(2)
    expect(doc.manifest.reportRevisionCount).toBeGreaterThanOrEqual(3)
    expect(doc.manifest.manifestSha256).toMatch(/^[0-9a-f]{64}$/)

    // Tampering with stored report bytes causes chart export integrity check to fail cleanly
    const [firstKey, originalBytes] = Array.from(storage.blobs.entries())[0]
    storage.blobs.set(firstKey, new Uint8Array([1, 2, 3, 4]))
    const corruptedExport = await callApi(drA, "GET", `/api/patients/${patient1Id}/chart/export`)
    expect(corruptedExport.status).toBe(500)
    expect((corruptedExport.body as { code: string }).code).toBe("integrity_error")
    // Restore original bytes
    storage.blobs.set(firstKey, originalBytes)
  })

  test("concurrent sign race, revoked clinician rejection, cross-practice encounter denial, and scheme withdrawal", async () => {
    // Cross-practice encounter access is denied
    expect((await callApi(drA, "GET", `/api/encounters/${encounterBId}/note`)).status).toBe(404)
    expect((await callApi(drA, "GET", `/api/patients/${patientUnassignedId}/chart`)).status).toBe(403)

    // Revoked clinician cannot be assigned to expected results or scheme requests
    const revokedExp = await callApi(drA, "POST", "/api/results/expected", {
      json: {
        patientId: patient1Id,
        test: "Lipogram",
        dueAt: "2026-12-05T15:00:00Z",
        assigneeId: "user_revoked_dr",
      },
    })
    expect(revokedExp.status).toBe(422)
    expect((revokedExp.body as { code: string }).code).toBe("invalid_clinician")

    // Concurrent signing on encounter2: exactly one succeeds and one gets 409 already_signed
    const idOk = await callApi(drB, "POST", `/api/encounters/${encounter2Id}/identity`, {
      json: { firstName: "Thabo", lastName: "Ndlovu", birthDate: "1995-09-20" },
    })
    expect(idOk.status).toBe(200)
    const draft = await callApi(drB, "PUT", `/api/encounters/${encounter2Id}/note`, {
      json: { revision: null, text: "Routine check-up; normal examination." },
    })
    expect(draft.status).toBe(200)

    const [signA, signB] = await Promise.all([
      callApi(drB, "POST", `/api/encounters/${encounter2Id}/note/sign`, { json: { revision: 1 } }),
      callApi(drB, "POST", `/api/encounters/${encounter2Id}/note/sign`, { json: { revision: 1 } }),
    ])
    const statuses = [signA.status, signB.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 409])

    // Scheme withdrawal before any response is drafted (revision: 0)
    const req2 = (
      await callApi(billingA, "POST", "/api/scheme", {
        json: {
          patientId: patientUnassignedId,
          reference: "DISC-AUTH-2026-101",
          title: "Pre-authorisation withdrawn by member",
          category: "authorisation",
          recipient: "Discovery Mock Pre-Auth",
          dueAt: "2026-12-07T15:00:00Z",
        },
      })
    ).body as SchemeRequest

    const withdrawn = await callApi(billingA, "POST", `/api/scheme/${req2.id}/reconcile`, {
      json: { revision: 0, withdraw: true },
    })
    expect(withdrawn.status).toBe(200)
    expect((withdrawn.body as SchemeRequest).state).toBe("withdrawn")
  })
})

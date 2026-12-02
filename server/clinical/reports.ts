import type { ExpectedResult, Report } from "../../shared/api"
import { audit, type Context, HttpError, type Query, readJson, transaction } from "../platform"
import {
  auditDenial,
  hasClinicianPatientAccess,
  hasRole,
  isoTimestamp,
  mapPgError,
  nullableIso,
  parseCivilDate,
  parseNonEmptyString,
  parseOptionalString,
  parseOptionalTimestamp,
  parseOptionalUuid,
  parsePositiveInt,
  parsePositiveIntString,
  parseSiteUrl,
  parseTimestamp,
  parseUuid,
  requireActiveClinician,
  requireRoleAudited,
  sha256Hex,
} from "./common"
import { extensionForMime, validateReportFile } from "./files"

interface ReportRow {
  id: string
  patient_id: string | null
  patient_name: string | null
  encounter_id: string | null
  current_revision: number
  title: string
  source: string
  report_date: string
  study_reference: string | null
  site_url: string | null
  assignee_id: string | null
  due_at: Date | string | null
  status: "unmatched" | "awaiting_review" | "reviewed"
  critical: boolean
  action: string | null
  follow_up: string | null
  follow_up_due_at: Date | string | null
  follow_up_completed_at: Date | string | null
  has_file: boolean
  clinician_can_view?: boolean
}

interface ExpectedResultRow {
  id: string
  patient_id: string
  patient_name?: string
  test: string
  due_at: Date | string
  assignee_id: string
  report_id: string | null
}

export function mapReportRow(row: ReportRow, includeClinicalDetail: boolean): Report {
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name,
    encounterId: row.encounter_id,
    revision: row.current_revision,
    title: row.title,
    source: row.source,
    reportDate: row.report_date,
    studyReference: row.study_reference,
    siteUrl: row.site_url,
    assigneeId: row.assignee_id,
    dueAt: nullableIso(row.due_at),
    status: row.status,
    critical: row.critical,
    action: includeClinicalDetail ? row.action : null,
    followUp: includeClinicalDetail ? row.follow_up : null,
    followUpDueAt: includeClinicalDetail ? nullableIso(row.follow_up_due_at) : null,
    followUpCompletedAt: includeClinicalDetail ? nullableIso(row.follow_up_completed_at) : null,
    hasFile: row.has_file,
  }
}

function mapExpectedRow(row: ExpectedResultRow): ExpectedResult {
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name,
    test: row.test,
    dueAt: isoTimestamp(row.due_at),
    assigneeId: row.assignee_id,
    reportId: row.report_id,
  }
}

const REPORT_SELECT = `
  SELECT r.id,
         r.patient_id,
         CASE
           WHEN p.id IS NULL THEN NULL
           ELSE p.first_name || ' ' || p.last_name
         END AS patient_name,
         r.encounter_id,
         r.current_revision,
         r.title,
         r.source,
         to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
         r.study_reference,
         r.site_url,
         r.assignee_id,
         r.due_at,
         r.status,
         r.critical,
         r.action,
         r.follow_up,
         r.follow_up_due_at,
         r.follow_up_completed_at,
         EXISTS (
           SELECT 1 FROM clinical_report_revision rev
            WHERE rev.practice_id = r.practice_id
              AND rev.report_id = r.id
              AND rev.revision = r.current_revision
         ) AS has_file
    FROM clinical_report r
    LEFT JOIN patient p
      ON p.practice_id = r.practice_id
     AND p.id = r.patient_id
`

export async function fetchPatientReports(
  db: Query,
  practiceId: string,
  patientId: string,
): Promise<Report[]> {
  const res = await db.query<ReportRow>(
    `${REPORT_SELECT}
      WHERE r.practice_id = $1
        AND r.patient_id = $2
      ORDER BY r.report_date DESC, r.created_at DESC`,
    [practiceId, patientId],
  )
  return res.rows.map((row) => mapReportRow(row, true))
}

async function fetchSingleReport(
  db: Query,
  practiceId: string,
  reportId: string,
  includeClinicalDetail: boolean,
): Promise<Report> {
  const res = await db.query<ReportRow>(
    `${REPORT_SELECT}
      WHERE r.practice_id = $1
        AND r.id = $2`,
    [practiceId, reportId],
  )
  const row = res.rows[0]
  if (!row) throw new HttpError(404, "not_found", "The requested report is unavailable.")
  return mapReportRow(row, includeClinicalDetail)
}

function parseFormString(form: FormData, key: string): string | null {
  const entry = form.get(key)
  if (entry === null) return null
  if (typeof entry !== "string") {
    throw new HttpError(400, "invalid_input", `${key} must be a text field.`)
  }
  const trimmed = entry.trim()
  return trimmed.length === 0 ? null : trimmed
}

function parseFormBool(form: FormData, key: string): { provided: boolean; value: boolean } {
  const raw = parseFormString(form, key)
  if (raw === null) return { provided: false, value: false }
  const lower = raw.toLowerCase()
  if (lower === "true" || lower === "1") return { provided: true, value: true }
  if (lower === "false" || lower === "0") return { provided: true, value: false }
  throw new HttpError(400, "invalid_input", `${key} must be true or false.`)
}

export async function listReports(context: Context): Promise<Response> {
  const { actor, db } = context
  await requireRoleAudited(db, actor, "report", "list", "intake", "clinician")

  const isClinician = hasRole(actor, "clinician")
  const isIntake = hasRole(actor, "intake")

  if (!isClinician && isIntake) {
    const reportsRes = await db.query<ReportRow>(
      `${REPORT_SELECT}
        WHERE r.practice_id = $1
        ORDER BY (r.status = 'unmatched') DESC, r.due_at ASC NULLS LAST, r.created_at DESC`,
      [actor.practiceId],
    )
    return Response.json({
      reports: reportsRes.rows.map((row) => mapReportRow(row, false)),
      expected: [],
    })
  }

  const clinicianAccessPredicate = `
    (
      r.assignee_id = $2
      OR (
        r.patient_id IS NOT NULL AND (
          EXISTS (SELECT 1 FROM encounter e WHERE e.practice_id = $1 AND e.patient_id = r.patient_id AND e.clinician_id = $2)
          OR EXISTS (SELECT 1 FROM clinical_report r2 WHERE r2.practice_id = $1 AND r2.patient_id = r.patient_id AND r2.assignee_id = $2)
          OR EXISTS (SELECT 1 FROM scheme_request sr WHERE sr.practice_id = $1 AND sr.patient_id = r.patient_id AND sr.clinician_id = $2)
        )
      )
    )
  `

  const reportsRes = isIntake
    ? await db.query<ReportRow>(
        `SELECT r.id,
                r.patient_id,
                CASE WHEN p.id IS NULL THEN NULL ELSE p.first_name || ' ' || p.last_name END AS patient_name,
                r.encounter_id,
                r.current_revision,
                r.title,
                r.source,
                to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
                r.study_reference,
                r.site_url,
                r.assignee_id,
                r.due_at,
                r.status,
                r.critical,
                r.action,
                r.follow_up,
                r.follow_up_due_at,
                r.follow_up_completed_at,
                EXISTS (
                  SELECT 1 FROM clinical_report_revision rev
                   WHERE rev.practice_id = r.practice_id
                     AND rev.report_id = r.id
                     AND rev.revision = r.current_revision
                ) AS has_file,
                ${clinicianAccessPredicate} AS clinician_can_view
           FROM clinical_report r
           LEFT JOIN patient p ON p.practice_id = r.practice_id AND p.id = r.patient_id
          WHERE r.practice_id = $1
          ORDER BY (r.status = 'unmatched') DESC, r.due_at ASC NULLS LAST, r.created_at DESC`,
        [actor.practiceId, actor.userId],
      )
    : await db.query<ReportRow>(
        `${REPORT_SELECT}
          WHERE r.practice_id = $1
            AND ${clinicianAccessPredicate}
          ORDER BY (r.status = 'awaiting_review') DESC, r.critical DESC, r.due_at ASC NULLS LAST, r.created_at DESC`,
        [actor.practiceId, actor.userId],
      )

  const expectedRes = await db.query<ExpectedResultRow>(
    `SELECT e.id, e.patient_id, p.first_name || ' ' || p.last_name AS patient_name, e.test, e.due_at, e.assignee_id, e.report_id
       FROM expected_result e JOIN patient p ON p.practice_id = e.practice_id AND p.id = e.patient_id
      WHERE e.practice_id = $1
        AND (
          e.assignee_id = $2
          OR EXISTS (SELECT 1 FROM encounter enc WHERE enc.practice_id = $1 AND enc.patient_id = e.patient_id AND enc.clinician_id = $2)
          OR EXISTS (SELECT 1 FROM clinical_report cr WHERE cr.practice_id = $1 AND cr.patient_id = e.patient_id AND cr.assignee_id = $2)
          OR EXISTS (SELECT 1 FROM scheme_request sr WHERE sr.practice_id = $1 AND sr.patient_id = e.patient_id AND sr.clinician_id = $2)
        )
      ORDER BY (e.report_id IS NULL) DESC, e.due_at ASC`,
    [actor.practiceId, actor.userId],
  )

  return Response.json({
    reports: reportsRes.rows.map((row) =>
      mapReportRow(row, isIntake ? Boolean(row.clinician_can_view) : true),
    ),
    expected: expectedRes.rows.map(mapExpectedRow),
  })
}

export async function uploadReport(request: Request, context: Context): Promise<Response> {
  const { actor, db } = context
  await requireRoleAudited(db, actor, "report", "upload", "intake", "clinician")

  let form: FormData
  try {
    form = await request.formData()
  } catch {
    throw new HttpError(400, "invalid_multipart", "Upload must be sent as multipart/form-data.")
  }

  const fileEntry = form.get("file")
  if (!fileEntry || typeof fileEntry === "string") {
    throw new HttpError(400, "missing_file", "A PDF, JPEG or PNG report file is required.")
  }

  const rawBytes = new Uint8Array(await fileEntry.arrayBuffer())
  const validatedFile = validateReportFile(rawBytes, fileEntry.type)

  const title = parseNonEmptyString(parseFormString(form, "title") ?? "", "title", 250)
  const source = parseNonEmptyString(parseFormString(form, "source") ?? "", "source", 200)
  const reportDate = parseCivilDate(parseFormString(form, "reportDate") ?? "", "reportDate")
  const patientId = parseOptionalUuid(parseFormString(form, "patientId"), "patientId")
  const encounterId = parseOptionalUuid(parseFormString(form, "encounterId"), "encounterId")
  const assigneeIdRaw = parseFormString(form, "assigneeId")
  const dueAt = parseOptionalTimestamp(parseFormString(form, "dueAt"), "dueAt")
  const criticalParsed = parseFormBool(form, "critical")
  const studyReference = parseOptionalString(parseFormString(form, "studyReference"), "studyReference", 150)
  const siteUrl = parseSiteUrl(parseFormString(form, "siteUrl"), "siteUrl")
  const replacesId = parseOptionalUuid(parseFormString(form, "replacesId"), "replacesId")
  const revisionRaw = parseFormString(form, "revision")
  const expectedRevision = revisionRaw !== null ? parsePositiveIntString(revisionRaw, "revision") : null

  if (!replacesId && encounterId && !patientId) {
    throw new HttpError(422, "encounter_requires_patient", "Select a verified patient when linking an encounter.")
  }
  if (!replacesId && siteUrl && !studyReference) {
    throw new HttpError(422, "study_reference_required", "Provide a study reference when linking an imaging portal URL.")
  }

  // Store encrypted/scanned bytes via platform storage; clean up if DB write fails.
  const storageKey = await context.reports.put(validatedFile.bytes)

  try {
    const report = await transaction(db, async (tx) => {
      if (replacesId) {
        const existingRes = await tx.query<{
          id: string
          patient_id: string | null
          encounter_id: string | null
          current_revision: number
          study_reference: string | null
          site_url: string | null
          assignee_id: string | null
          due_at: Date | string | null
          critical: boolean
        }>(
          `SELECT id, patient_id, encounter_id, current_revision, study_reference, site_url, assignee_id, due_at, critical
             FROM clinical_report
            WHERE practice_id = $1 AND id = $2
            FOR UPDATE`,
          [actor.practiceId, replacesId],
        )
        const existing = existingRes.rows[0]
        if (!existing) {
          throw new HttpError(404, "not_found", "The report being corrected was not found.")
        }
        if (expectedRevision !== null && expectedRevision !== existing.current_revision) {
          throw new HttpError(409, "stale_revision", "The report changed since you loaded it. Reload before uploading a correction.")
        }
        if (patientId && existing.patient_id && patientId !== existing.patient_id) {
          throw new HttpError(409, "patient_mismatch", "A corrected report must belong to the same patient as the original report.")
        }
        const effectivePatientId = patientId ?? existing.patient_id
        if (effectivePatientId) {
          const pat = await tx.query<{ id: string }>(
            "SELECT id FROM patient WHERE practice_id = $1 AND id = $2",
            [actor.practiceId, effectivePatientId],
          )
          if (!pat.rows[0]) {
            throw new HttpError(404, "not_found", "The specified patient was not found in this practice.")
          }
        }
        const effectiveEncounterId = encounterId ?? existing.encounter_id
        if (effectiveEncounterId) {
          if (!effectivePatientId) {
            throw new HttpError(422, "encounter_requires_patient", "Select a verified patient when linking an encounter.")
          }
          const enc = await tx.query<{ patient_id: string }>(
            "SELECT patient_id FROM encounter WHERE practice_id = $1 AND id = $2",
            [actor.practiceId, effectiveEncounterId],
          )
          if (!enc.rows[0]) {
            throw new HttpError(404, "not_found", "The specified encounter was not found in this practice.")
          }
          if (enc.rows[0].patient_id !== effectivePatientId) {
            throw new HttpError(409, "encounter_patient_mismatch", "The encounter does not belong to this patient.")
          }
        }
        if (existing.study_reference && studyReference && studyReference !== existing.study_reference) {
          throw new HttpError(409, "study_mismatch", "Study reference on a corrected report must match the original study.")
        }
        const effectiveStudyRef = studyReference ?? existing.study_reference
        const effectiveSiteUrl = siteUrl ?? existing.site_url
        if (effectiveSiteUrl && !effectiveStudyRef) {
          throw new HttpError(422, "study_reference_required", "Provide a study reference when linking an imaging portal URL.")
        }
        const effectiveAssigneeId = assigneeIdRaw
          ? await requireActiveClinician(tx, actor.practiceId, assigneeIdRaw, "assigneeId")
          : existing.assignee_id
        const effectiveDueAt = dueAt ?? nullableIso(existing.due_at)
        const effectiveCritical = criticalParsed.provided ? criticalParsed.value : existing.critical
        const nextRevision = existing.current_revision + 1
        const nextStatus = effectivePatientId ? "awaiting_review" : "unmatched"

        await tx.query(
          `INSERT INTO clinical_report_revision (
             practice_id, report_id, revision, title, source, report_date,
             study_reference, site_url, critical, storage_key, mime_type,
             size_bytes, sha256, uploaded_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            actor.practiceId,
            existing.id,
            nextRevision,
            title,
            source,
            reportDate,
            effectiveStudyRef,
            effectiveSiteUrl,
            effectiveCritical,
            storageKey,
            validatedFile.mimeType,
            validatedFile.sizeBytes,
            validatedFile.sha256,
            actor.userId,
          ],
        )

        await tx.query(
          `UPDATE clinical_report
              SET patient_id = $3,
                  encounter_id = $4,
                  current_revision = $5,
                  title = $6,
                  source = $7,
                  report_date = $8,
                  study_reference = $9,
                  site_url = $10,
                  assignee_id = $11,
                  due_at = $12,
                  status = $13,
                  critical = $14,
                  action = NULL,
                  reviewed_by = NULL,
                  reviewed_at = NULL,
                  follow_up = NULL,
                  follow_up_due_at = NULL,
                  follow_up_completed_at = NULL,
                  follow_up_completed_by = NULL,
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [
            actor.practiceId,
            existing.id,
            effectivePatientId,
            effectiveEncounterId,
            nextRevision,
            title,
            source,
            reportDate,
            effectiveStudyRef,
            effectiveSiteUrl,
            effectiveAssigneeId,
            effectiveDueAt,
            nextStatus,
            effectiveCritical,
          ],
        )

        await audit(tx, actor, "report.corrected", "report", `${existing.id}:rev${nextRevision}`)
        return fetchSingleReport(tx, actor.practiceId, existing.id, hasRole(actor, "clinician"))
      }

      // New report upload
      let resolvedAssigneeId: string | null = null
      if (assigneeIdRaw) {
        resolvedAssigneeId = await requireActiveClinician(tx, actor.practiceId, assigneeIdRaw, "assigneeId")
      }

      if (patientId) {
        const pat = await tx.query<{ id: string }>(
          "SELECT id FROM patient WHERE practice_id = $1 AND id = $2",
          [actor.practiceId, patientId],
        )
        if (!pat.rows[0]) {
          throw new HttpError(404, "not_found", "The specified patient was not found in this practice.")
        }
      }

      if (encounterId) {
        const enc = await tx.query<{ patient_id: string; clinician_id: string }>(
          "SELECT patient_id, clinician_id FROM encounter WHERE practice_id = $1 AND id = $2",
          [actor.practiceId, encounterId],
        )
        if (!enc.rows[0]) {
          throw new HttpError(404, "not_found", "The specified encounter was not found in this practice.")
        }
        if (enc.rows[0].patient_id !== patientId) {
          throw new HttpError(409, "encounter_patient_mismatch", "The encounter does not belong to this patient.")
        }
        if (!resolvedAssigneeId) {
          resolvedAssigneeId = enc.rows[0].clinician_id
        }
      }

      if (patientId && !resolvedAssigneeId && hasRole(actor, "clinician")) {
        resolvedAssigneeId = actor.userId
      }

      const status = patientId ? "awaiting_review" : "unmatched"
      const insertReport = await tx.query<{ id: string }>(
        `INSERT INTO clinical_report (
           practice_id, patient_id, encounter_id, current_revision, title, source,
           report_date, study_reference, site_url, assignee_id, due_at, status,
           critical, created_by
         ) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING id`,
        [
          actor.practiceId,
          patientId,
          encounterId,
          title,
          source,
          reportDate,
          studyReference,
          siteUrl,
          resolvedAssigneeId,
          dueAt,
          status,
          criticalParsed.value,
          actor.userId,
        ],
      )
      const reportId = insertReport.rows[0].id

      await tx.query(
        `INSERT INTO clinical_report_revision (
           practice_id, report_id, revision, title, source, report_date,
           study_reference, site_url, critical, storage_key, mime_type,
           size_bytes, sha256, uploaded_by
         ) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          actor.practiceId,
          reportId,
          title,
          source,
          reportDate,
          studyReference,
          siteUrl,
          criticalParsed.value,
          storageKey,
          validatedFile.mimeType,
          validatedFile.sizeBytes,
          validatedFile.sha256,
          actor.userId,
        ],
      )

      await audit(tx, actor, "report.uploaded", "report", `${reportId}:rev1`)
      return fetchSingleReport(tx, actor.practiceId, reportId, hasRole(actor, "clinician"))
    })

    return Response.json(report, { status: 201 })
  } catch (error) {
    await context.reports.remove(storageKey).catch(() => {})
    mapPgError(error)
  }
}

export async function fileOrReassignReport(
  request: Request,
  context: Context,
  rawReportId: string,
): Promise<Response> {
  const { actor, db } = context
  const reportId = parseUuid(rawReportId, "reportId")
  await requireRoleAudited(db, actor, "report", reportId, "intake", "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const patientId = parseUuid(body.patientId, "patientId")
  const encounterId = parseOptionalUuid(body.encounterId, "encounterId")
  const assigneeIdInput = parseNonEmptyString(body.assigneeId, "assigneeId", 200)
  const dueAt = parseTimestamp(body.dueAt, "dueAt")
  const revision = parsePositiveInt(body.revision, "revision")

  let denied = false
  try {
    const report = await transaction(db, async (tx) => {
      const existingRes = await tx.query<{
        id: string
        patient_id: string | null
        encounter_id: string | null
        current_revision: number
        assignee_id: string | null
        status: "unmatched" | "awaiting_review" | "reviewed"
      }>(
        `SELECT id, patient_id, encounter_id, current_revision, assignee_id, status
           FROM clinical_report
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, reportId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, "not_found", "The requested report is unavailable.")
      }
      if (existing.current_revision !== revision) {
        throw new HttpError(409, "stale_revision", "The report changed since you loaded it. Reload before filing.")
      }

      const pat = await tx.query<{ id: string }>(
        "SELECT id FROM patient WHERE practice_id = $1 AND id = $2",
        [actor.practiceId, patientId],
      )
      if (!pat.rows[0]) {
        throw new HttpError(404, "not_found", "The specified patient was not found in this practice.")
      }
      const assigneeId = await requireActiveClinician(tx, actor.practiceId, assigneeIdInput, "assigneeId")

      if (encounterId) {
        const enc = await tx.query<{ patient_id: string }>(
          "SELECT patient_id FROM encounter WHERE practice_id = $1 AND id = $2",
          [actor.practiceId, encounterId],
        )
        if (!enc.rows[0]) {
          throw new HttpError(404, "not_found", "The specified encounter was not found in this practice.")
        }
        if (enc.rows[0].patient_id !== patientId) {
          throw new HttpError(409, "encounter_patient_mismatch", "The encounter does not belong to this patient.")
        }
      }

      if (existing.patient_id === null) {
        // Match an unmatched report
        await tx.query(
          `UPDATE clinical_report
              SET patient_id = $3,
                  encounter_id = $4,
                  assignee_id = $5,
                  due_at = $6,
                  status = 'awaiting_review',
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [actor.practiceId, reportId, patientId, encounterId, assigneeId, dueAt],
        )
        await audit(tx, actor, "report.filed", "report", `${reportId}:rev${revision}`)
      } else {
        // Reassignment on an already-matched report
        if (existing.patient_id !== patientId) {
          throw new HttpError(
            409,
            "patient_mismatch",
            "A filed report cannot be moved to a different patient through reassignment.",
          )
        }
        if (existing.assignee_id !== null) {
          if (!hasRole(actor, "clinician")) {
            denied = true
            throw new HttpError(403, "forbidden", "Only an authorised clinician can reassign a filed report.")
          }
          const allowed =
            existing.assignee_id === actor.userId ||
            (await hasClinicianPatientAccess(tx, actor.practiceId, actor.userId, existing.patient_id))
          if (!allowed) {
            denied = true
            throw new HttpError(403, "forbidden", "You are not authorised to reassign this report.")
          }
        }

        await tx.query(
          `UPDATE clinical_report
              SET encounter_id = COALESCE($3, encounter_id),
                  assignee_id = $4,
                  due_at = $5,
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [actor.practiceId, reportId, encounterId, assigneeId, dueAt],
        )
        await audit(tx, actor, "report.reassigned", "report", `${reportId}:rev${revision}`)
      }

      return fetchSingleReport(tx, actor.practiceId, reportId, hasRole(actor, "clinician"))
    })

    return Response.json(report)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "report", reportId)
    }
    mapPgError(error)
  }
}

export async function downloadReportFile(
  request: Request,
  context: Context,
  rawReportId: string,
): Promise<Response> {
  const { actor, db } = context
  const reportId = parseUuid(rawReportId, "reportId")
  const url = new URL(request.url)
  const revisionParam = url.searchParams.get("revision")
  const requestedRevision =
    revisionParam !== null && revisionParam.trim() !== ""
      ? parsePositiveIntString(revisionParam, "revision")
      : null

  const reportRes = await db.query<{
    id: string
    patient_id: string | null
    assignee_id: string | null
    status: "unmatched" | "awaiting_review" | "reviewed"
    current_revision: number
  }>(
    `SELECT id, patient_id, assignee_id, status, current_revision
       FROM clinical_report
      WHERE practice_id = $1 AND id = $2`,
    [actor.practiceId, reportId],
  )
  const report = reportRes.rows[0]
  if (!report) {
    await auditDenial(db, actor, "report_file", reportId)
    throw new HttpError(404, "not_found", "The requested report is unavailable.")
  }

  const targetRevision = requestedRevision ?? report.current_revision
  const revRes = await db.query<{
    revision: number
    storage_key: string
    mime_type: string
    size_bytes: number
    sha256: string
  }>(
    `SELECT revision, storage_key, mime_type, size_bytes, sha256
       FROM clinical_report_revision
      WHERE practice_id = $1 AND report_id = $2 AND revision = $3`,
    [actor.practiceId, reportId, targetRevision],
  )
  const rev = revRes.rows[0]
  if (!rev) {
    await auditDenial(db, actor, "report_file", `${reportId}:rev${targetRevision}`)
    throw new HttpError(404, "not_found", "The requested report revision is unavailable.")
  }

  let authorized = false
  if (report.patient_id === null) {
    // Unmatched report stays in the restricted intake queue until matched.
    authorized = hasRole(actor, "intake")
  } else {
    if (hasRole(actor, "clinician")) {
      authorized =
        report.assignee_id === actor.userId ||
        (await hasClinicianPatientAccess(db, actor.practiceId, actor.userId, report.patient_id))
    }
    if (!authorized && hasRole(actor, "sender")) {
      // Sender access is strictly bounded to an exact approved scheme response attachment.
      const approvedRes = await db.query<{ ok: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM scheme_response_revision srr
             JOIN scheme_request sr
               ON sr.practice_id = srr.practice_id
              AND sr.id = srr.request_id
            WHERE srr.practice_id = $1
              AND srr.report_id = $2
              AND srr.report_revision = $3
              AND srr.approved_at IS NOT NULL
              AND srr.invalidated_at IS NULL
              AND sr.patient_id = $4
              AND sr.state IN ('ready', 'uncertain', 'sent', 'acknowledged', 'resolved')
         ) AS ok`,
        [actor.practiceId, reportId, targetRevision, report.patient_id],
      )
      authorized = Boolean(approvedRes.rows[0]?.ok)
    }
  }

  if (!authorized) {
    await auditDenial(db, actor, "report_file", `${reportId}:rev${targetRevision}`)
    throw new HttpError(403, "forbidden", "You are not authorised to access this report file.")
  }

  let bytes: Uint8Array
  try {
    bytes = await context.reports.get(rev.storage_key)
  } catch {
    throw new HttpError(500, "storage_unavailable", "The stored report file could not be retrieved.")
  }

  if (bytes.byteLength !== rev.size_bytes || sha256Hex(bytes) !== rev.sha256) {
    throw new HttpError(500, "integrity_error", "Stored report integrity verification failed.")
  }

  await audit(db, actor, "report.file_downloaded", "report_file", `${reportId}:rev${targetRevision}`)

  const ext = extensionForMime(rev.mime_type)
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": rev.mime_type,
      "Content-Disposition": `inline; filename="report-${reportId}-rev${targetRevision}.${ext}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  })
}

export async function reviewReport(
  request: Request,
  context: Context,
  rawReportId: string,
): Promise<Response> {
  const { actor, db } = context
  const reportId = parseUuid(rawReportId, "reportId")
  await requireRoleAudited(db, actor, "report", reportId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const revision = parsePositiveInt(body.revision, "revision")
  const action = parseNonEmptyString(body.action, "action", 1000)
  const followUp = parseOptionalString(body.followUp, "followUp", 1000)
  const followUpDueAt = parseOptionalTimestamp(body.followUpDueAt, "followUpDueAt")

  if (followUpDueAt && !followUp) {
    throw new HttpError(422, "follow_up_required", "Describe the follow-up task when setting a follow-up due date.")
  }

  let denied = false
  try {
    const report = await transaction(db, async (tx) => {
      const existingRes = await tx.query<{
        id: string
        patient_id: string | null
        assignee_id: string | null
        current_revision: number
      }>(
        `SELECT id, patient_id, assignee_id, current_revision
           FROM clinical_report
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, reportId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, "not_found", "The requested report is unavailable.")
      }
      if (!existing.patient_id) {
        throw new HttpError(409, "report_unmatched", "File this report to a verified patient before reviewing.")
      }
      if (existing.assignee_id !== actor.userId) {
        denied = true
        throw new HttpError(
          403,
          "forbidden",
          "Only the assigned clinician can review this report. Reassign to a covering clinician first.",
        )
      }
      if (existing.current_revision !== revision) {
        throw new HttpError(
          409,
          "stale_revision",
          "A newer revision of this report exists. Review the latest revision.",
        )
      }

      await tx.query(
        `UPDATE clinical_report_revision
            SET action = $4,
                reviewed_by = $5,
                reviewed_at = now(),
                follow_up = $6,
                follow_up_due_at = $7,
                follow_up_completed_at = NULL,
                follow_up_completed_by = NULL
          WHERE practice_id = $1 AND report_id = $2 AND revision = $3`,
        [actor.practiceId, reportId, revision, action, actor.userId, followUp, followUpDueAt],
      )

      await tx.query(
        `UPDATE clinical_report
            SET status = 'reviewed',
                action = $3,
                reviewed_by = $4,
                reviewed_at = now(),
                follow_up = $5,
                follow_up_due_at = $6,
                follow_up_completed_at = NULL,
                follow_up_completed_by = NULL,
                updated_at = now()
          WHERE practice_id = $1 AND id = $2`,
        [actor.practiceId, reportId, action, actor.userId, followUp, followUpDueAt],
      )

      await audit(tx, actor, "report.reviewed", "report", `${reportId}:rev${revision}`)
      return fetchSingleReport(tx, actor.practiceId, reportId, true)
    })

    return Response.json(report)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "report", reportId)
    }
    mapPgError(error)
  }
}

export async function completeReportFollowUp(
  request: Request,
  context: Context,
  rawReportId: string,
): Promise<Response> {
  const { actor, db } = context
  const reportId = parseUuid(rawReportId, "reportId")
  await requireRoleAudited(db, actor, "report", reportId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const revision = parsePositiveInt(body.revision, "revision")

  let denied = false
  try {
    const report = await transaction(db, async (tx) => {
      const existingRes = await tx.query<{
        id: string
        patient_id: string | null
        assignee_id: string | null
        current_revision: number
        follow_up: string | null
        follow_up_completed_at: Date | string | null
      }>(
        `SELECT id, patient_id, assignee_id, current_revision, follow_up, follow_up_completed_at
           FROM clinical_report
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, reportId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, "not_found", "The requested report is unavailable.")
      }
      if (!existing.patient_id) {
        throw new HttpError(409, "report_unmatched", "This report has not been filed to a patient.")
      }
      const allowed =
        existing.assignee_id === actor.userId ||
        (await hasClinicianPatientAccess(tx, actor.practiceId, actor.userId, existing.patient_id))
      if (!allowed) {
        denied = true
        throw new HttpError(403, "forbidden", "You are not authorised to complete follow-up on this report.")
      }
      if (existing.current_revision !== revision) {
        throw new HttpError(409, "stale_revision", "A newer revision of this report exists.")
      }
      if (!existing.follow_up) {
        throw new HttpError(409, "no_follow_up", "This report has no open follow-up task.")
      }

      if (existing.follow_up_completed_at === null) {
        await tx.query(
          `UPDATE clinical_report_revision
              SET follow_up_completed_at = now(),
                  follow_up_completed_by = $4
            WHERE practice_id = $1 AND report_id = $2 AND revision = $3`,
          [actor.practiceId, reportId, revision, actor.userId],
        )
        await tx.query(
          `UPDATE clinical_report
              SET follow_up_completed_at = now(),
                  follow_up_completed_by = $3,
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [actor.practiceId, reportId, actor.userId],
        )
        await audit(tx, actor, "report.follow_up_completed", "report", `${reportId}:rev${revision}`)
      }

      return fetchSingleReport(tx, actor.practiceId, reportId, true)
    })

    return Response.json(report)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "report", reportId)
    }
    mapPgError(error)
  }
}

export async function createExpectedResult(request: Request, context: Context): Promise<Response> {
  const { actor, db } = context
  await requireRoleAudited(db, actor, "expected_result", "create", "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const patientId = parseUuid(body.patientId, "patientId")
  const test = parseNonEmptyString(body.test, "test", 250)
  const dueAt = parseTimestamp(body.dueAt, "dueAt")
  const assigneeIdInput = parseNonEmptyString(body.assigneeId, "assigneeId", 200)

  try {
    const result = await transaction(db, async (tx) => {
      const pat = await tx.query<{ id: string }>(
        "SELECT id FROM patient WHERE practice_id = $1 AND id = $2",
        [actor.practiceId, patientId],
      )
      if (!pat.rows[0]) {
        throw new HttpError(404, "not_found", "The specified patient was not found in this practice.")
      }
      if (!await hasClinicianPatientAccess(tx, actor.practiceId, actor.userId, patientId)) {
        throw new HttpError(403, "forbidden", "This patient is outside your clinical work.")
      }
      const assigneeId = await requireActiveClinician(tx, actor.practiceId, assigneeIdInput, "assigneeId")

      const inserted = await tx.query<ExpectedResultRow>(
        `INSERT INTO expected_result (practice_id, patient_id, test, due_at, assignee_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, patient_id, test, due_at, assignee_id, report_id`,
        [actor.practiceId, patientId, test, dueAt, assigneeId, actor.userId],
      )
      const row = inserted.rows[0]
      await audit(tx, actor, "expected_result.created", "expected_result", row.id)
      return mapExpectedRow(row)
    })

    return Response.json(result, { status: 201 })
  } catch (error) {
    mapPgError(error)
  }
}

export async function matchExpectedResult(
  request: Request,
  context: Context,
  rawExpectedId: string,
): Promise<Response> {
  const { actor, db } = context
  const expectedId = parseUuid(rawExpectedId, "expectedResultId")
  await requireRoleAudited(db, actor, "expected_result", expectedId, "clinician", "intake")

  const body = await readJson<Record<string, unknown>>(request)
  const reportId = parseUuid(body.reportId, "reportId")

  let denied = false
  try {
    const result = await transaction(db, async (tx) => {
      const existingRes = await tx.query<ExpectedResultRow>(
        `SELECT id, patient_id, test, due_at, assignee_id, report_id
           FROM expected_result
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, expectedId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, "not_found", "The expected result record was not found.")
      }

      if (!hasRole(actor, "intake")) {
        const allowed =
          existing.assignee_id === actor.userId ||
          (await hasClinicianPatientAccess(tx, actor.practiceId, actor.userId, existing.patient_id))
        if (!allowed) {
          denied = true
          throw new HttpError(403, "forbidden", "You are not authorised to match this expected result.")
        }
      }

      const reportRes = await tx.query<{ id: string; patient_id: string | null }>(
        `SELECT id, patient_id
           FROM clinical_report
          WHERE practice_id = $1 AND id = $2`,
        [actor.practiceId, reportId],
      )
      const report = reportRes.rows[0]
      if (!report) {
        throw new HttpError(404, "not_found", "The specified report was not found in this practice.")
      }
      if (!report.patient_id || report.patient_id !== existing.patient_id) {
        throw new HttpError(
          409,
          "report_patient_mismatch",
          "The selected report must be filed to the same patient as the expected result.",
        )
      }

      const updated = await tx.query<ExpectedResultRow>(
        `UPDATE expected_result
            SET report_id = $3,
                matched_by = $4,
                matched_at = now()
          WHERE practice_id = $1 AND id = $2
          RETURNING id, patient_id, test, due_at, assignee_id, report_id`,
        [actor.practiceId, expectedId, reportId, actor.userId],
      )
      await audit(tx, actor, "expected_result.matched", "expected_result", expectedId)
      return mapExpectedRow(updated.rows[0])
    })

    return Response.json(result)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "expected_result", expectedId)
    }
    mapPgError(error)
  }
}

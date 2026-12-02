import type { Actor, SchemeRequest, SchemeResponse, SchemeState } from "../../shared/api"
import { audit, type Context, HttpError, type Query, readJson, transaction } from "../platform"
import {
  auditDenial,
  hasRole,
  isoTimestamp,
  mapPgError,
  nullableIso,
  parseBoolean,
  parseNonEmptyString,
  parseNullableRevision,
  parseOptionalString,
  parseOptionalUuid,
  parsePositiveInt,
  parseTimestamp,
  parseUuid,
  requireActiveClinician,
  requireRoleAudited,
  sha256Hex,
} from "./common"

const VALID_CATEGORIES = new Set(["authorisation", "benefit", "claim", "appeal"] as const)
type SchemeCategory = "authorisation" | "benefit" | "claim" | "appeal"

const APPROVED_VISIBLE_STATES = new Set<SchemeState>([
  "ready",
  "uncertain",
  "sent",
  "acknowledged",
  "resolved",
])

interface SchemeRequestRow {
  id: string
  patient_id: string
  patient_name?: string
  reference: string
  title: string
  category: SchemeCategory
  recipient: string
  due_at: Date | string
  clinician_id: string | null
  state: SchemeState
  approved_revision: number | null
  receipt_reference: string | null
  decision: string | null
}

interface SchemeResponseRow {
  id: string
  request_id: string
  revision: number
  recipient: string
  body: string
  report_id: string | null
  report_revision: number | null
  report_sha256: string | null
  authority: string | null
  bound_patient_id: string | null
  bound_category: string | null
  approval_sha256: string | null
  approved_at: Date | string | null
  invalidated_at: Date | string | null
}

function computeApprovalSha256(params: {
  practiceId: string
  requestId: string
  patientId: string
  category: string
  reference: string
  recipient: string
  revision: number
  body: string
  reportId: string | null
  reportRevision: number | null
  reportSha256: string | null
  authority: string | null
}): string {
  return sha256Hex(
    JSON.stringify({
      practiceId: params.practiceId,
      requestId: params.requestId,
      patientId: params.patientId,
      category: params.category,
      reference: params.reference,
      recipient: params.recipient,
      revision: params.revision,
      body: params.body,
      reportId: params.reportId,
      reportRevision: params.reportRevision,
      reportSha256: params.reportSha256,
      authority: params.authority,
    }),
  )
}

function mapResponseRow(row: SchemeResponseRow): SchemeResponse {
  return {
    revision: row.revision,
    recipient: row.recipient,
    body: row.body,
    reportId: row.report_id,
    reportRevision: row.report_revision,
    authority: row.authority,
    approvedAt: nullableIso(row.approved_at),
  }
}

function canViewResponse(
  actor: Actor,
  req: SchemeRequestRow,
  latest: SchemeResponseRow | null,
): boolean {
  if (hasRole(actor, "clinician") && req.clinician_id === actor.userId) {
    return true
  }
  if (
    hasRole(actor, "sender") &&
    latest !== null &&
    latest.approved_at !== null &&
    latest.invalidated_at === null &&
    APPROVED_VISIBLE_STATES.has(req.state)
  ) {
    return true
  }
  return false
}

function mapRequestRow(
  actor: Actor,
  req: SchemeRequestRow,
  latest: SchemeResponseRow | null,
): SchemeRequest {
  const base: SchemeRequest = {
    id: req.id,
    patientId: req.patient_id,
    patientName: req.patient_name,
    reference: req.reference,
    title: req.title,
    category: req.category,
    recipient: req.recipient,
    dueAt: isoTimestamp(req.due_at),
    clinicianId: req.clinician_id,
    state: req.state,
    receiptReference: req.receipt_reference,
    decision: req.decision,
    responseRevision: req.approved_revision ?? latest?.revision,
  }
  if (canViewResponse(actor, req, latest)) {
    base.response = latest ? mapResponseRow(latest) : null
  }
  return base
}

async function fetchLatestResponse(
  db: Query,
  practiceId: string,
  requestId: string,
): Promise<SchemeResponseRow | null> {
  const res = await db.query<SchemeResponseRow>(
    `SELECT id, request_id, revision, recipient, body, report_id, report_revision,
            report_sha256, authority, bound_patient_id, bound_category,
            approval_sha256, approved_at, invalidated_at
       FROM scheme_response_revision
      WHERE practice_id = $1 AND request_id = $2
      ORDER BY revision DESC
      LIMIT 1`,
    [practiceId, requestId],
  )
  return res.rows[0] ?? null
}

async function fetchRequestAndMap(
  db: Query,
  actor: Actor,
  requestId: string,
): Promise<SchemeRequest> {
  const reqRes = await db.query<SchemeRequestRow>(
    `SELECT sr.*, p.first_name || ' ' || p.last_name AS patient_name
       FROM scheme_request sr JOIN patient p ON p.practice_id = sr.practice_id AND p.id = sr.patient_id
      WHERE sr.practice_id = $1 AND sr.id = $2`,
    [actor.practiceId, requestId],
  )
  const req = reqRes.rows[0]
  if (!req) throw new HttpError(404, "not_found", "The scheme request is unavailable.")
  const latest = await fetchLatestResponse(db, actor.practiceId, requestId)
  return mapRequestRow(actor, req, latest)
}

export async function listSchemeRequests(context: Context): Promise<Response> {
  const { actor, db } = context
  await requireRoleAudited(db, actor, "scheme_request", "list", "billing", "sender", "clinician")

  const seeAllInPractice = hasRole(actor, "billing") || hasRole(actor, "sender")

  const reqRes = seeAllInPractice
    ? await db.query<SchemeRequestRow>(
        `SELECT sr.*, p.first_name || ' ' || p.last_name AS patient_name
           FROM scheme_request sr JOIN patient p ON p.practice_id = sr.practice_id AND p.id = sr.patient_id
          WHERE sr.practice_id = $1
          ORDER BY (sr.state IN ('resolved', 'withdrawn')) ASC, sr.due_at ASC, sr.created_at DESC`,
        [actor.practiceId],
      )
    : await db.query<SchemeRequestRow>(
        `SELECT sr.*, p.first_name || ' ' || p.last_name AS patient_name
           FROM scheme_request sr JOIN patient p ON p.practice_id = sr.practice_id AND p.id = sr.patient_id
          WHERE sr.practice_id = $1 AND sr.clinician_id = $2
          ORDER BY (sr.state IN ('resolved', 'withdrawn')) ASC, sr.due_at ASC, sr.created_at DESC`,
        [actor.practiceId, actor.userId],
      )

  const requestIds = reqRes.rows.map((r) => r.id)
  const latestByRequest = new Map<string, SchemeResponseRow>()

  if (requestIds.length > 0 && (hasRole(actor, "clinician") || hasRole(actor, "sender"))) {
    const respRes = await db.query<SchemeResponseRow>(
      `SELECT DISTINCT ON (request_id)
              id, request_id, revision, recipient, body, report_id, report_revision,
              report_sha256, authority, bound_patient_id, bound_category,
              approval_sha256, approved_at, invalidated_at
         FROM scheme_response_revision
        WHERE practice_id = $1 AND request_id = ANY($2::uuid[])
        ORDER BY request_id, revision DESC`,
      [actor.practiceId, requestIds],
    )
    for (const row of respRes.rows) {
      latestByRequest.set(row.request_id, row)
    }
  }

  let exposedResponseCount = 0
  const requests = reqRes.rows.map((req) => {
    const latest = latestByRequest.get(req.id) ?? null
    const mapped = mapRequestRow(actor, req, latest)
    if (mapped.response) exposedResponseCount++
    return mapped
  })

  if (exposedResponseCount > 0) {
    await audit(db, actor, "scheme.response_viewed", "scheme_request", `list:${exposedResponseCount}`)
  }

  return Response.json({ requests })
}

export async function createSchemeRequest(request: Request, context: Context): Promise<Response> {
  const { actor, db } = context
  await requireRoleAudited(db, actor, "scheme_request", "create", "billing", "sender")

  const body = await readJson<Record<string, unknown>>(request)
  const patientId = parseUuid(body.patientId, "patientId")
  const reference = parseNonEmptyString(body.reference, "reference", 120)
  const title = parseNonEmptyString(body.title, "title", 250)
  const rawCategory = parseNonEmptyString(body.category, "category", 40)
  if (!VALID_CATEGORIES.has(rawCategory as SchemeCategory)) {
    throw new HttpError(
      422,
      "invalid_category",
      "category must be authorisation, benefit, claim, or appeal.",
    )
  }
  const category = rawCategory as SchemeCategory
  const recipient = parseNonEmptyString(body.recipient, "recipient", 200)
  const dueAt = parseTimestamp(body.dueAt, "dueAt")

  try {
    const created = await transaction(db, async (tx) => {
      const pat = await tx.query<{ id: string }>(
        "SELECT id FROM patient WHERE practice_id = $1 AND id = $2",
        [actor.practiceId, patientId],
      )
      if (!pat.rows[0]) {
        throw new HttpError(404, "not_found", "The specified patient was not found in this practice.")
      }

      const inserted = await tx.query<SchemeRequestRow>(
        `INSERT INTO scheme_request (
           practice_id, patient_id, reference, title, category, recipient, due_at,
           state, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'received',$8)
         RETURNING id, patient_id, reference, title, category, recipient, due_at,
                   clinician_id, state, approved_revision, receipt_reference, decision`,
        [actor.practiceId, patientId, reference, title, category, recipient, dueAt, actor.userId],
      )
      const row = inserted.rows[0]
      await audit(tx, actor, "scheme.created", "scheme_request", row.id)
      return mapRequestRow(actor, row, null)
    })

    return Response.json(created, { status: 201 })
  } catch (error) {
    mapPgError(error)
  }
}

export async function verifySchemeRequest(
  request: Request,
  context: Context,
  rawRequestId: string,
): Promise<Response> {
  const { actor, db } = context
  const requestId = parseUuid(rawRequestId, "schemeRequestId")
  await requireRoleAudited(db, actor, "scheme_request", requestId, "billing", "sender")

  const body = await readJson<Record<string, unknown>>(request)
  const verified = parseBoolean(body.verified, "verified")
  if (!verified) {
    throw new HttpError(422, "verification_required", "verified must be true to verify a scheme request.")
  }
  const clinicianIdInput = parseNonEmptyString(body.clinicianId, "clinicianId", 200)
  const recipient = parseNonEmptyString(body.recipient, "recipient", 200)

  try {
    const updated = await transaction(db, async (tx) => {
      const reqRes = await tx.query<SchemeRequestRow>(
        `SELECT id, patient_id, reference, title, category, recipient, due_at,
                clinician_id, state, approved_revision, receipt_reference, decision
           FROM scheme_request
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, requestId],
      )
      const req = reqRes.rows[0]
      if (!req) {
        throw new HttpError(404, "not_found", "The scheme request is unavailable.")
      }
      if (
        req.state === "uncertain" ||
        req.state === "sent" ||
        req.state === "acknowledged" ||
        req.state === "resolved" ||
        req.state === "withdrawn"
      ) {
        throw new HttpError(
          409,
          "invalid_transition",
          "Reopen the request before changing verification or recipient.",
        )
      }

      const clinicianId = await requireActiveClinician(tx, actor.practiceId, clinicianIdInput, "clinicianId")
      const latest = await fetchLatestResponse(tx, actor.practiceId, requestId)
      const recipientChanged = req.recipient !== recipient

      let nextState: SchemeState = req.state
      let nextApprovedRevision: number | null = req.approved_revision

      if (req.state === "received") {
        nextState = "verified"
      } else if (req.state === "ready" && (recipientChanged || (latest && latest.recipient !== recipient))) {
        // Changing a verified recipient invalidates existing approval and forces renewed clinician approval.
        nextState = "awaiting_approval"
        nextApprovedRevision = null
        if (latest) {
          await tx.query(
            `UPDATE scheme_response_revision
                SET invalidated_at = now(),
                    invalidated_reason = 'recipient_changed'
              WHERE practice_id = $1 AND id = $2`,
            [actor.practiceId, latest.id],
          )
          await tx.query(
            `INSERT INTO scheme_response_revision (
               practice_id, request_id, revision, recipient, body,
               report_id, report_revision, report_sha256, authority, updated_by
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              actor.practiceId,
              requestId,
              latest.revision + 1,
              recipient,
              latest.body,
              latest.report_id,
              latest.report_revision,
              latest.report_sha256,
              latest.authority,
              actor.userId,
            ],
          )
        }
      } else if (req.state === "awaiting_approval" && latest && latest.approved_at === null && recipientChanged) {
        // Bump unapproved draft revision so stale clinician tabs cannot approve against the old recipient.
        await tx.query(
          `UPDATE scheme_response_revision
              SET revision = revision + 1,
                  recipient = $3,
                  updated_by = $4,
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2 AND approved_at IS NULL`,
          [actor.practiceId, latest.id, recipient, actor.userId],
        )
      }

      await tx.query(
        `UPDATE scheme_request
            SET clinician_id = $3,
                recipient = $4,
                state = $5,
                approved_revision = $6,
                verified_by = $7,
                verified_at = now(),
                updated_at = now()
          WHERE practice_id = $1 AND id = $2`,
        [actor.practiceId, requestId, clinicianId, recipient, nextState, nextApprovedRevision, actor.userId],
      )

      await audit(
        tx,
        actor,
        recipientChanged && req.state === "ready" ? "scheme.approval_invalidated" : "scheme.verified",
        "scheme_request",
        requestId,
      )

      return fetchRequestAndMap(tx, actor, requestId)
    })

    return Response.json(updated)
  } catch (error) {
    mapPgError(error)
  }
}

export async function saveSchemeResponse(
  request: Request,
  context: Context,
  rawRequestId: string,
): Promise<Response> {
  const { actor, db } = context
  const requestId = parseUuid(rawRequestId, "schemeRequestId")
  await requireRoleAudited(db, actor, "scheme_request", requestId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const expectedRevision = parseNullableRevision(body.revision, "revision")
  const responseBody = parseNonEmptyString(body.body, "body", 50_000)
  const reportId = parseOptionalUuid(body.reportId, "reportId")
  const reportRevision =
    body.reportRevision === undefined || body.reportRevision === null
      ? null
      : parsePositiveInt(body.reportRevision, "reportRevision")
  const authority = parseOptionalString(body.authority, "authority", 500)

  if ((reportId !== null) !== (reportRevision !== null)) {
    throw new HttpError(
      422,
      "invalid_attachment",
      "Provide both reportId and reportRevision when attaching a clinical report.",
    )
  }

  let denied = false
  try {
    const updated = await transaction(db, async (tx) => {
      const reqRes = await tx.query<SchemeRequestRow>(
        `SELECT id, patient_id, reference, title, category, recipient, due_at,
                clinician_id, state, approved_revision, receipt_reference, decision
           FROM scheme_request
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, requestId],
      )
      const req = reqRes.rows[0]
      if (!req) {
        denied = true
        throw new HttpError(404, "not_found", "The scheme request is unavailable.")
      }
      if (req.clinician_id !== actor.userId) {
        denied = true
        throw new HttpError(403, "forbidden", "Only the assigned clinician can draft this scheme response.")
      }
      if (req.state === "received") {
        throw new HttpError(409, "not_verified", "Verify the scheme request and recipient before drafting a response.")
      }
      if (req.state !== "verified" && req.state !== "awaiting_approval" && req.state !== "ready") {
        throw new HttpError(
          409,
          "invalid_transition",
          "Reopen the request before creating a new response revision.",
        )
      }

      let reportSha256: string | null = null
      if (reportId !== null && reportRevision !== null) {
        const repRes = await tx.query<{ patient_id: string | null; sha256: string }>(
          `SELECT r.patient_id, rev.sha256
             FROM clinical_report_revision rev
             JOIN clinical_report r
               ON r.practice_id = rev.practice_id
              AND r.id = rev.report_id
            WHERE rev.practice_id = $1
              AND rev.report_id = $2
              AND rev.revision = $3`,
          [actor.practiceId, reportId, reportRevision],
        )
        const rep = repRes.rows[0]
        if (!rep) {
          throw new HttpError(404, "not_found", "The selected report revision was not found in this practice.")
        }
        if (rep.patient_id !== req.patient_id) {
          denied = true
          throw new HttpError(
            409,
            "attachment_patient_mismatch",
            "The attached report does not belong to the patient on this scheme request.",
          )
        }
        reportSha256 = rep.sha256
      }

      const latest = await fetchLatestResponse(tx, actor.practiceId, requestId)
      let nextRevision: number

      if (!latest) {
        if (expectedRevision !== null) {
          throw new HttpError(
            409,
            "stale_revision",
            "No response exists yet. Send null revision to create revision 1.",
          )
        }
        nextRevision = 1
        await tx.query(
          `INSERT INTO scheme_response_revision (
             practice_id, request_id, revision, recipient, body,
             report_id, report_revision, report_sha256, authority, updated_by
           ) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9)`,
          [
            actor.practiceId,
            requestId,
            req.recipient,
            responseBody,
            reportId,
            reportRevision,
            reportSha256,
            authority,
            actor.userId,
          ],
        )
      } else {
        if (expectedRevision !== latest.revision) {
          throw new HttpError(
            409,
            "stale_revision",
            "The scheme response changed after you loaded it. Reload before saving.",
          )
        }
        nextRevision = latest.revision + 1
        if (latest.approved_at === null) {
          await tx.query(
            `UPDATE scheme_response_revision
                SET revision = $3,
                    recipient = $4,
                    body = $5,
                    report_id = $6,
                    report_revision = $7,
                    report_sha256 = $8,
                    authority = $9,
                    updated_by = $10,
                    updated_at = now()
              WHERE practice_id = $1 AND id = $2 AND approved_at IS NULL`,
            [
              actor.practiceId,
              latest.id,
              nextRevision,
              req.recipient,
              responseBody,
              reportId,
              reportRevision,
              reportSha256,
              authority,
              actor.userId,
            ],
          )
        } else {
          // Preserve prior approved revision untouched and create a new unapproved revision.
          await tx.query(
            `INSERT INTO scheme_response_revision (
               practice_id, request_id, revision, recipient, body,
               report_id, report_revision, report_sha256, authority, updated_by
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              actor.practiceId,
              requestId,
              nextRevision,
              req.recipient,
              responseBody,
              reportId,
              reportRevision,
              reportSha256,
              authority,
              actor.userId,
            ],
          )
        }
      }

      await tx.query(
        `UPDATE scheme_request
            SET state = 'awaiting_approval',
                approved_revision = NULL,
                updated_at = now()
          WHERE practice_id = $1 AND id = $2`,
        [actor.practiceId, requestId],
      )

      await audit(tx, actor, "scheme.response_saved", "scheme_request", `${requestId}:rev${nextRevision}`)
      return fetchRequestAndMap(tx, actor, requestId)
    })

    return Response.json(updated)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "scheme_request", requestId)
    }
    mapPgError(error)
  }
}

export async function approveSchemeResponse(
  request: Request,
  context: Context,
  rawRequestId: string,
): Promise<Response> {
  const { actor, db } = context
  const requestId = parseUuid(rawRequestId, "schemeRequestId")
  await requireRoleAudited(db, actor, "scheme_request", requestId, "clinician")

  const body = await readJson<Record<string, unknown>>(request)
  const revision = parsePositiveInt(body.revision, "revision")

  let denied = false
  try {
    const updated = await transaction(db, async (tx) => {
      const reqRes = await tx.query<SchemeRequestRow>(
        `SELECT id, patient_id, reference, title, category, recipient, due_at,
                clinician_id, state, approved_revision, receipt_reference, decision
           FROM scheme_request
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, requestId],
      )
      const req = reqRes.rows[0]
      if (!req) {
        denied = true
        throw new HttpError(404, "not_found", "The scheme request is unavailable.")
      }
      if (req.clinician_id !== actor.userId) {
        denied = true
        throw new HttpError(403, "forbidden", "Only the assigned clinician can approve this scheme response.")
      }
      if (req.state === "received") {
        throw new HttpError(409, "not_verified", "Verify the scheme request before approving a response.")
      }
      if (req.state !== "awaiting_approval") {
        throw new HttpError(409, "invalid_transition", "This scheme request is not awaiting clinical approval.")
      }

      const latest = await fetchLatestResponse(tx, actor.practiceId, requestId)
      if (!latest) {
        throw new HttpError(409, "no_response", "Draft a response before approving.")
      }
      if (latest.revision !== revision) {
        throw new HttpError(
          409,
          "stale_revision",
          "The response changed after you loaded it. Review the latest revision before approving.",
        )
      }
      if (latest.approved_at !== null) {
        throw new HttpError(409, "already_approved", "This response revision is already approved.")
      }
      if (!latest.authority) {
        throw new HttpError(409, "authority_pending", "Record the disclosure authority before approving this response.")
      }
      if (latest.recipient !== req.recipient) {
        throw new HttpError(
          409,
          "recipient_changed",
          "The verified recipient changed. Review and save the response before approving.",
        )
      }

      if (latest.report_id !== null && latest.report_revision !== null) {
        const repRes = await tx.query<{ patient_id: string | null; sha256: string }>(
          `SELECT r.patient_id, rev.sha256
             FROM clinical_report_revision rev
             JOIN clinical_report r
               ON r.practice_id = rev.practice_id
              AND r.id = rev.report_id
            WHERE rev.practice_id = $1
              AND rev.report_id = $2
              AND rev.revision = $3`,
          [actor.practiceId, latest.report_id, latest.report_revision],
        )
        const rep = repRes.rows[0]
        if (!rep || rep.patient_id !== req.patient_id || rep.sha256 !== latest.report_sha256) {
          throw new HttpError(
            409,
            "attachment_invalid",
            "The attached report is no longer valid for this patient.",
          )
        }
      }

      const approvalSha256 = computeApprovalSha256({
        practiceId: actor.practiceId,
        requestId: req.id,
        patientId: req.patient_id,
        category: req.category,
        reference: req.reference,
        recipient: req.recipient,
        revision: latest.revision,
        body: latest.body,
        reportId: latest.report_id,
        reportRevision: latest.report_revision,
        reportSha256: latest.report_sha256,
        authority: latest.authority,
      })

      await tx.query(
        `UPDATE scheme_response_revision
            SET bound_patient_id = $3,
                bound_category = $4,
                approval_sha256 = $5,
                approved_by = $6,
                approved_at = now(),
                updated_at = now()
          WHERE practice_id = $1 AND id = $2 AND approved_at IS NULL`,
        [actor.practiceId, latest.id, req.patient_id, req.category, approvalSha256, actor.userId],
      )

      await tx.query(
        `UPDATE scheme_request
            SET state = 'ready',
                approved_revision = $3,
                updated_at = now()
          WHERE practice_id = $1 AND id = $2`,
        [actor.practiceId, requestId, latest.revision],
      )

      await audit(tx, actor, "scheme.approved", "scheme_request", `${requestId}:rev${revision}`)
      return fetchRequestAndMap(tx, actor, requestId)
    })

    return Response.json(updated)
  } catch (error) {
    if (denied) {
      await auditDenial(db, actor, "scheme_request", requestId)
    }
    mapPgError(error)
  }
}

export async function sendSchemeResponse(
  request: Request,
  context: Context,
  rawRequestId: string,
): Promise<Response> {
  const { actor, db } = context
  const requestId = parseUuid(rawRequestId, "schemeRequestId")
  await requireRoleAudited(db, actor, "scheme_request", requestId, "sender")

  const body = await readJson<Record<string, unknown>>(request)
  const revision = parsePositiveInt(body.revision, "revision")
  const outcome = body.outcome
  if (outcome !== "sent" && outcome !== "uncertain") {
    throw new HttpError(422, "invalid_outcome", "outcome must be sent or uncertain.")
  }

  try {
    const updated = await transaction(db, async (tx) => {
      const reqRes = await tx.query<SchemeRequestRow>(
        `SELECT id, patient_id, reference, title, category, recipient, due_at,
                clinician_id, state, approved_revision, receipt_reference, decision
           FROM scheme_request
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, requestId],
      )
      const req = reqRes.rows[0]
      if (!req) {
        throw new HttpError(404, "not_found", "The scheme request is unavailable.")
      }
      if (req.state === "uncertain") {
        throw new HttpError(
          409,
          "uncertain_delivery_pending",
          "Reconcile the uncertain delivery before attempting another send.",
        )
      }
      if (req.state === "received" || req.state === "verified" || req.state === "awaiting_approval") {
        throw new HttpError(409, "not_approved", "Only a clinician-approved response can be sent.")
      }
      if (req.state !== "ready") {
        throw new HttpError(409, "invalid_transition", "This scheme request is not ready to send.")
      }
      if (req.approved_revision !== revision) {
        throw new HttpError(
          409,
          "stale_revision",
          "Only the exact approved response revision can be sent.",
        )
      }

      const revRes = await tx.query<SchemeResponseRow>(
        `SELECT id, request_id, revision, recipient, body, report_id, report_revision,
                report_sha256, authority, bound_patient_id, bound_category,
                approval_sha256, approved_at, invalidated_at
           FROM scheme_response_revision
          WHERE practice_id = $1 AND request_id = $2 AND revision = $3`,
        [actor.practiceId, requestId, revision],
      )
      const rev = revRes.rows[0]
      if (!rev || rev.approved_at === null || rev.invalidated_at !== null) {
        throw new HttpError(409, "not_approved", "The requested response revision does not have an active approval.")
      }
      if (
        rev.recipient !== req.recipient ||
        rev.bound_patient_id !== req.patient_id ||
        rev.bound_category !== req.category
      ) {
        throw new HttpError(409, "approval_invalidated", "Request details changed after approval.")
      }

      const expectedHash = computeApprovalSha256({
        practiceId: actor.practiceId,
        requestId: req.id,
        patientId: req.patient_id,
        category: req.category,
        reference: req.reference,
        recipient: req.recipient,
        revision: rev.revision,
        body: rev.body,
        reportId: rev.report_id,
        reportRevision: rev.report_revision,
        reportSha256: rev.report_sha256,
        authority: rev.authority,
      })
      if (rev.approval_sha256 !== expectedHash) {
        throw new HttpError(409, "approval_invalidated", "Approved package integrity check failed.")
      }

      if (rev.report_id !== null && rev.report_revision !== null) {
        const repRes = await tx.query<{ patient_id: string | null; sha256: string }>(
          `SELECT r.patient_id, rev.sha256
             FROM clinical_report_revision rev
             JOIN clinical_report r
               ON r.practice_id = rev.practice_id
              AND r.id = rev.report_id
            WHERE rev.practice_id = $1
              AND rev.report_id = $2
              AND rev.revision = $3`,
          [actor.practiceId, rev.report_id, rev.report_revision],
        )
        const rep = repRes.rows[0]
        if (!rep || rep.patient_id !== req.patient_id || rep.sha256 !== rev.report_sha256) {
          throw new HttpError(409, "attachment_invalid", "The approved attachment is no longer valid.")
        }
      }

      // Bounded synthetic mock dispatch only: record locally, never make real external sends.
      await tx.query(
        `INSERT INTO scheme_dispatch_event (
           practice_id, request_id, response_revision, recipient, channel, outcome, sent_by
         ) VALUES ($1, $2, $3, $4, 'mock_recipient', $5, $6)`,
        [actor.practiceId, requestId, revision, req.recipient, outcome, actor.userId],
      )

      await tx.query(
        `UPDATE scheme_request
            SET state = $3,
                last_sent_revision = $4,
                last_sent_by = $5,
                last_sent_at = now(),
                updated_at = now()
          WHERE practice_id = $1 AND id = $2`,
        [actor.practiceId, requestId, outcome, revision, actor.userId],
      )

      await audit(
        tx,
        actor,
        outcome === "sent" ? "scheme.sent" : "scheme.send_uncertain",
        "scheme_request",
        `${requestId}:rev${revision}`,
      )

      return fetchRequestAndMap(tx, actor, requestId)
    })

    return Response.json(updated)
  } catch (error) {
    mapPgError(error)
  }
}

export async function reconcileSchemeRequest(
  request: Request,
  context: Context,
  rawRequestId: string,
): Promise<Response> {
  const { actor, db } = context
  const requestId = parseUuid(rawRequestId, "schemeRequestId")
  await requireRoleAudited(db, actor, "scheme_request", requestId, "sender", "billing")

  const body = await readJson<Record<string, unknown>>(request)
  const rawRevision = body.revision
  if (typeof rawRevision !== "number" || !Number.isInteger(rawRevision) || rawRevision < 0 || rawRevision > 1_000_000) {
    throw new HttpError(400, "invalid_input", "revision must be a non-negative integer.")
  }
  const receiptReference = parseOptionalString(body.receiptReference, "receiptReference", 150)
  const decision = parseOptionalString(body.decision, "decision", 500)
  const reopen = body.reopen === undefined ? false : parseBoolean(body.reopen, "reopen")
  const withdraw = body.withdraw === undefined ? false : parseBoolean(body.withdraw, "withdraw")

  if (!receiptReference && !decision && !reopen && !withdraw) {
    throw new HttpError(
      400,
      "invalid_input",
      "Provide receiptReference, decision, reopen, or withdraw to reconcile.",
    )
  }
  if (reopen && withdraw) {
    throw new HttpError(400, "invalid_input", "Cannot both reopen and withdraw a scheme request.")
  }
  if (withdraw && (receiptReference || decision)) {
    throw new HttpError(400, "invalid_input", "Cannot record a receipt or decision while withdrawing.")
  }

  try {
    const updated = await transaction(db, async (tx) => {
      const reqRes = await tx.query<SchemeRequestRow>(
        `SELECT id, patient_id, reference, title, category, recipient, due_at,
                clinician_id, state, approved_revision, receipt_reference, decision
           FROM scheme_request
          WHERE practice_id = $1 AND id = $2
          FOR UPDATE`,
        [actor.practiceId, requestId],
      )
      const req = reqRes.rows[0]
      if (!req) {
        throw new HttpError(404, "not_found", "The scheme request is unavailable.")
      }

      const latest = await fetchLatestResponse(tx, actor.practiceId, requestId)
      const currentRevision = latest?.revision ?? 0
      if (rawRevision !== currentRevision) {
        throw new HttpError(
          409,
          "stale_revision",
          "The scheme request revision has changed. Reload before reconciling.",
        )
      }

      if (withdraw) {
        if (req.state === "resolved" || req.state === "withdrawn") {
          throw new HttpError(409, "invalid_transition", "A resolved or withdrawn request cannot be withdrawn.")
        }
        await tx.query(
          `UPDATE scheme_request
              SET state = 'withdrawn',
                  approved_revision = NULL,
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [actor.practiceId, requestId],
        )
        await tx.query(
          `INSERT INTO scheme_reconciliation_event (
             practice_id, request_id, response_revision, event_type, actor_id
           ) VALUES ($1, $2, $3, 'withdraw', $4)`,
          [actor.practiceId, requestId, latest?.revision ?? null, actor.userId],
        )
        await audit(tx, actor, "scheme.withdrawn", "scheme_request", `${requestId}:rev${currentRevision}`)
        return fetchRequestAndMap(tx, actor, requestId)
      }

      if (reopen) {
        if (receiptReference) {
          throw new HttpError(
            400,
            "invalid_input",
            "Do not combine reopen with a receiptReference; record receipt separately or reopen for retry/follow-up.",
          )
        }
        if (req.state === "uncertain") {
          if (decision) {
            throw new HttpError(
              409,
              "receipt_required",
              "Reconcile uncertain delivery before recording a funding decision.",
            )
          }
          // Confirmed not delivered by mock recipient: return to ready so sender can safely retry the approved revision.
          const hasActiveApproval =
            latest !== null &&
            latest.approved_at !== null &&
            latest.invalidated_at === null &&
            req.approved_revision === latest.revision
          const targetState: SchemeState = hasActiveApproval ? "ready" : "awaiting_approval"
          await tx.query(
            `UPDATE scheme_request
                SET state = $3,
                    updated_at = now()
              WHERE practice_id = $1 AND id = $2`,
            [actor.practiceId, requestId, targetState],
          )
          await tx.query(
            `INSERT INTO scheme_reconciliation_event (
               practice_id, request_id, response_revision, event_type, actor_id
             ) VALUES ($1, $2, $3, 'reopen', $4)`,
            [actor.practiceId, requestId, latest?.revision ?? null, actor.userId],
          )
          await audit(tx, actor, "scheme.uncertain_reconciled", "scheme_request", `${requestId}:rev${currentRevision}`)
          return fetchRequestAndMap(tx, actor, requestId)
        }

        if (req.state === "sent" || req.state === "acknowledged" || req.state === "resolved") {
          // Scheme returned for further information: require a new clinician response revision and approval.
          await tx.query(
            `UPDATE scheme_request
                SET state = 'awaiting_approval',
                    approved_revision = NULL,
                    decision = COALESCE($3, decision),
                    decision_recorded_by = CASE WHEN $3 IS NOT NULL THEN $4 ELSE decision_recorded_by END,
                    decision_recorded_at = CASE WHEN $3 IS NOT NULL THEN now() ELSE decision_recorded_at END,
                    updated_at = now()
              WHERE practice_id = $1 AND id = $2`,
            [actor.practiceId, requestId, decision, actor.userId],
          )
          await tx.query(
            `INSERT INTO scheme_reconciliation_event (
               practice_id, request_id, response_revision, event_type, decision, actor_id
             ) VALUES ($1, $2, $3, 'reopen', $4, $5)`,
            [actor.practiceId, requestId, latest?.revision ?? null, decision, actor.userId],
          )
          await audit(tx, actor, "scheme.reopened", "scheme_request", `${requestId}:rev${currentRevision}`)
          return fetchRequestAndMap(tx, actor, requestId)
        }

        throw new HttpError(409, "invalid_transition", "Only an uncertain, sent, acknowledged, or resolved request can be reopened.")
      }

      // Recording receiptReference and/or decision distinctly
      if (req.state === "uncertain" && !receiptReference) {
        throw new HttpError(
          409,
          "receipt_required",
          "Confirm a receipt reference or reopen the uncertain delivery before recording a decision.",
        )
      }
      if (req.state !== "uncertain" && req.state !== "sent" && req.state !== "acknowledged") {
        throw new HttpError(
          409,
          "invalid_transition",
          "Receipts and decisions can only be recorded after a response has been sent.",
        )
      }

      let nextState: SchemeState = req.state

      if (receiptReference) {
        if (req.state === "acknowledged" && req.receipt_reference && req.receipt_reference !== receiptReference) {
          throw new HttpError(
            409,
            "receipt_already_recorded",
            "A different receipt reference is already recorded for this send.",
          )
        }
        await tx.query(
          `UPDATE scheme_request
              SET receipt_reference = $3,
                  receipt_recorded_by = $4,
                  receipt_recorded_at = now(),
                  state = 'acknowledged',
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [actor.practiceId, requestId, receiptReference, actor.userId],
        )
        await tx.query(
          `INSERT INTO scheme_reconciliation_event (
             practice_id, request_id, response_revision, event_type, receipt_reference, actor_id
           ) VALUES ($1, $2, $3, 'receipt', $4, $5)`,
          [actor.practiceId, requestId, latest?.revision ?? null, receiptReference, actor.userId],
        )
        await audit(tx, actor, "scheme.receipt_recorded", "scheme_request", `${requestId}:rev${currentRevision}`)
        nextState = "acknowledged"
      }

      if (decision) {
        await tx.query(
          `UPDATE scheme_request
              SET decision = $3,
                  decision_recorded_by = $4,
                  decision_recorded_at = now(),
                  state = 'resolved',
                  updated_at = now()
            WHERE practice_id = $1 AND id = $2`,
          [actor.practiceId, requestId, decision, actor.userId],
        )
        await tx.query(
          `INSERT INTO scheme_reconciliation_event (
             practice_id, request_id, response_revision, event_type, decision, actor_id
           ) VALUES ($1, $2, $3, 'decision', $4, $5)`,
          [actor.practiceId, requestId, latest?.revision ?? null, decision, actor.userId],
        )
        await audit(tx, actor, "scheme.decision_recorded", "scheme_request", `${requestId}:rev${currentRevision}`)
        nextState = "resolved"
      }

      void nextState
      return fetchRequestAndMap(tx, actor, requestId)
    })

    return Response.json(updated)
  } catch (error) {
    mapPgError(error)
  }
}

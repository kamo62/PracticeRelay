import { recordingDisclosureVersion, recordingMaxBytes, recordingMimeTypes, type RecordingStatus } from "../../shared/recording"
import { audit, HttpError, readJson, transaction, type Context, type Query } from "../platform"
import { auditDenial, isoTimestamp, nullableIso, parseUuid, requireRoleAudited, sha256Hex } from "./common"

type ConsentRow = {
  id: string
  status: NonNullable<RecordingStatus["consent"]>["status"]
  at: Date
  disclosureVersion: string
  savedAt: Date | null
  blobId: string | null
  mimeType: string | null
  sha256: string | null
}

async function visit(db: Query, context: Context, id: string, lock = false) {
  const { actor } = context
  const { rows: [row] } = await db.query<{ ended: boolean; clinician: string; verified: boolean }>(`
    SELECT e.clinician_id AS clinician, e.ended_at IS NOT NULL AS ended, EXISTS (
      SELECT 1 FROM encounter_identity_confirmation i
      WHERE i.practice_id = e.practice_id AND i.encounter_id = e.id AND i.patient_id = e.patient_id
    ) AS verified FROM encounter e WHERE e.practice_id = $1 AND e.id = $2 ${lock ? "FOR UPDATE OF e" : ""}
  `, [actor.practiceId, id])
  if (!row || row.clinician !== actor.userId) {
    if (!lock) await auditDenial(context.db, actor, "encounter_recording", id)
    throw new HttpError(row ? 403 : 404, row ? "forbidden" : "not_found", "This encounter recording is unavailable.")
  }
  if (!row.verified) throw new HttpError(409, "identity_not_confirmed", "Confirm patient identity before recording audio.")
  return row
}

async function latest(db: Query, practiceId: string, id: string): Promise<ConsentRow | null> {
  const { rows: [row] } = await db.query<ConsentRow>(`
    SELECT c.id, c.status, c.recorded_at AS at, c.disclosure_version AS "disclosureVersion",
      a.blob_id AS "blobId", a.recorded_at AS "savedAt", a.mime_type AS "mimeType", a.sha256
    FROM encounter_recording_consent c LEFT JOIN encounter_audio a
      ON a.practice_id = c.practice_id AND a.encounter_id = c.encounter_id AND a.consent_id = c.id
    WHERE c.practice_id = $1 AND c.encounter_id = $2
    ORDER BY c.sequence DESC LIMIT 1
  `, [practiceId, id])
  return row ?? null
}

async function status(context: Context, id: string): Promise<RecordingStatus> {
  const { db, actor } = context
  const row = await latest(db, actor.practiceId, id)
  const cleanup = row?.status === "withdrawn" && Boolean((await db.query(
    "SELECT 1 FROM encounter_audio WHERE practice_id = $1 AND encounter_id = $2 AND blob_id IS NOT NULL LIMIT 1",
    [actor.practiceId, id],
  )).rowCount)
  return {
    consent: row ? { id: row.id, status: row.status, at: isoTimestamp(row.at), disclosureVersion: row.disclosureVersion } : null,
    savedAt: row?.status === "granted" && row.blobId ? nullableIso(row.savedAt) : null,
    cleanupPending: cleanup,
  }
}

async function setConsent(request: Request, context: Context, id: string) {
  const { db, actor, reports } = context
  const body = await readJson<{ status?: unknown; disclosureVersion?: unknown }>(request)
  const choice = body.status
  if ((choice !== "granted" && choice !== "declined" && choice !== "withdrawn") || body.disclosureVersion !== recordingDisclosureVersion) {
    throw new HttpError(422, "invalid_consent", "Record the patient’s decision using the current recording disclosure.")
  }
  const withdrawnFiles = await transaction(db, async (tx) => {
    const encounter = await visit(tx, context, id, true)
    const prior = await latest(tx, actor.practiceId, id)
    if (choice === "withdrawn" ? prior?.status !== "granted" && prior?.status !== "withdrawn"
      : encounter.ended || (choice === "declined" && prior?.status === "granted")) {
      throw new HttpError(409, "invalid_consent_transition", "The recording decision cannot be changed this way.")
    }
    if (prior?.status === "withdrawn" && choice !== "withdrawn" && (await tx.query(
      "SELECT 1 FROM encounter_audio WHERE practice_id = $1 AND encounter_id = $2 AND blob_id IS NOT NULL LIMIT 1",
      [actor.practiceId, id],
    )).rowCount) throw new HttpError(409, "recording_cleanup_pending", "Retry cleanup of the withdrawn recording first.")
    if (prior?.status !== choice) {
      await tx.query(`
        INSERT INTO encounter_recording_consent (practice_id, encounter_id, status, disclosure_version, recorded_by)
        VALUES ($1,$2,$3,$4,$5)
      `, [actor.practiceId, id, choice, recordingDisclosureVersion, actor.userId])
      await audit(tx, actor, `recording.consent_${choice}`, "encounter", id)
    }
    if (choice !== "withdrawn") return []
    const { rows } = await tx.query<{ blobId: string }>(
      'SELECT blob_id AS "blobId" FROM encounter_audio WHERE practice_id = $1 AND encounter_id = $2 AND blob_id IS NOT NULL',
      [actor.practiceId, id],
    )
    return rows
  })
  for (const { blobId } of withdrawnFiles) {
    try {
      await reports.remove(blobId)
      await db.query("UPDATE encounter_audio SET blob_id = NULL WHERE practice_id = $1 AND encounter_id = $2 AND blob_id = $3",
        [actor.practiceId, id, blobId])
    } catch {
      await audit(db, actor, "recording.cleanup_pending", "encounter", id)
    }
  }
  return Response.json(await status(context, id))
}

function verifyAudio(bytes: Uint8Array, mime: string) {
  const signature = Buffer.from(bytes.subarray(0, 12))
  return (mime === "audio/webm" && signature.readUInt32BE(0) === 0x1a45dfa3) ||
    (mime === "audio/mp4" && signature.toString("ascii", 4, 8) === "ftyp") ||
    (mime === "audio/ogg" && signature.toString("ascii", 0, 4) === "OggS")
}

async function saveAudio(request: Request, context: Context, id: string, consentId: string) {
  const { db, actor, reports } = context
  await visit(db, context, id)
  const mime = request.headers.get("Content-Type")?.split(";")[0].trim()
  if (!mime || !recordingMimeTypes.some((type) => type === mime)) {
    throw new HttpError(415, "invalid_audio_type", "Choose a browser that can capture supported audio.")
  }
  if (Number(request.headers.get("Content-Length")) > recordingMaxBytes) {
    throw new HttpError(413, "file_size", "The recording exceeds the 10 MB limit.")
  }
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length > recordingMaxBytes) throw new HttpError(413, "file_size", "The recording exceeds the 10 MB limit.")
  if (bytes.length < 12 || !verifyAudio(bytes, mime)) throw new HttpError(422, "invalid_audio", "The browser did not provide usable audio.")
  const sha256 = sha256Hex(bytes)
  let blobId: string | undefined
  try {
    await transaction(db, async (tx) => {
      await visit(tx, context, id, true)
      const consent = await latest(tx, actor.practiceId, id)
      if (consent?.id !== consentId || consent.status !== "granted") {
        throw new HttpError(409, "recording_consent_changed", "Consent changed. This audio cannot be saved.")
      }
      if (consent.blobId) {
        if (consent.sha256 === sha256 && consent.mimeType === mime) return
        throw new HttpError(409, "recording_already_saved", "This encounter already has its authorised recording.")
      }
      blobId = await reports.put(bytes)
      await tx.query(`
        INSERT INTO encounter_audio (practice_id, encounter_id, consent_id, blob_id, mime_type, sha256)
        VALUES ($1,$2,$3,$4,$5,$6)
      `, [actor.practiceId, id, consentId, blobId, mime, sha256])
      await audit(tx, actor, "recording.saved", "encounter", id)
    })
  } catch (error) {
    if (blobId) await reports.remove(blobId)
    throw error
  }
  return Response.json(await status(context, id))
}

export async function handleRecording(request: Request, context: Context, encounter: string, part?: string) {
  const { actor, db, reports } = context
  const id = parseUuid(encounter, "encounterId")
  await requireRoleAudited(db, actor, "encounter_recording", id, "clinician")
  if (request.method === "PUT" && part === "consent") return setConsent(request, context, id)
  if (request.method === "PUT" && part) return saveAudio(request, context, id, parseUuid(part, "consentId"))
  if (request.method !== "GET") return
  await visit(db, context, id)
  if (!part) return Response.json(await status(context, id))
  if (part !== "file") return
  const consent = await latest(db, actor.practiceId, id)
  if (consent?.status !== "granted" || !consent.blobId || !consent.mimeType) {
    throw new HttpError(404, "not_found", "No authorised recording is available.")
  }
  const bytes = await reports.get(consent.blobId)
  if (sha256Hex(bytes) !== consent.sha256) throw new HttpError(500, "integrity_error", "Recording integrity verification failed.")
  if ((await latest(db, actor.practiceId, id))?.id !== consent.id) {
    throw new HttpError(404, "not_found", "No authorised recording is available.")
  }
  await audit(db, actor, "recording.played", "encounter", id)
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": consent.mimeType, "Cache-Control": "no-store" } })
}

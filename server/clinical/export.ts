import { PDFDocument, StandardFonts, rgb } from "pdf-lib"
import type { Chart, FilingStatus, Patient } from "../../shared/api"
import type { Consultation } from "../../shared/consultation"
import { HttpError, type ReportStorage } from "../platform"
import { sha256Hex } from "./common"
import { noteContentHash } from "./consultation"

export interface SignedNoteExportData {
  practiceId: string
  practiceName: string
  patient: Patient
  noteId: string
  encounterId: string
  revision: number
  text: string
  amendmentReason: string | null
  signedAt: string
  signedBy: string
  filingStatus: FilingStatus
  contentSha256: string
  contentHashFormat?: "consultation-v1"
}

function formatSast(iso: string): string {
  const date = new Date(iso)
  // South Africa Standard Time is fixed UTC+2 with no DST.
  const shifted = new Date(date.getTime() + 2 * 60 * 60 * 1000)
  return shifted.toISOString().replace("T", " ").slice(0, 19) + " SAST"
}

function sanitizePdfText(input: string): string {
  // pdf-lib StandardFonts use WinAnsi encoding (Latin-1 subset). Replace unsupported code points cleanly.
  return input
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, "?")
}

export function renderSignedNoteText(data: SignedNoteExportData): string {
  const lines: string[] = [
    "CLINICAL ENCOUNTER NOTE (SIGNED)",
    `Practice: ${data.practiceName} (${data.practiceId})`,
    `Patient: ${data.patient.firstName} ${data.patient.lastName} (DOB: ${data.patient.birthDate}, ID: ${data.patient.id})`,
    `Encounter Reference: ${data.encounterId}`,
    `Note Revision ID: ${data.noteId}`,
    `Revision: ${data.revision}`,
    `Signed By: ${data.signedBy}`,
    `Signed At: ${data.signedAt} (${formatSast(data.signedAt)})`,
    `Filing Status: ${data.filingStatus}`,
  ]
  if (data.amendmentReason) {
    lines.push(`Amendment Reason: ${data.amendmentReason}`)
  }
  lines.push(`Content SHA-256${data.contentHashFormat ? ` (${data.contentHashFormat})` : ""}: ${data.contentSha256}`)
  lines.push("")
  lines.push("--- CLINICAL NOTE ---")
  lines.push(data.text)
  lines.push("")
  return lines.join("\n")
}

export async function renderSignedNotePdf(data: SignedNoteExportData): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.setTitle(`Signed Clinical Note - Encounter ${data.encounterId} Rev ${data.revision}`)
  pdf.setAuthor(sanitizePdfText(data.signedBy))
  pdf.setCreator("PracticeRelay")
  pdf.setSubject(`Patient ${data.patient.id} Encounter ${data.encounterId} Revision ${data.revision}`)

  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)

  const pageWidth = 595.28 // A4
  const pageHeight = 841.89
  const margin = 48
  const maxWidth = pageWidth - margin * 2
  const lineHeight = 14

  let page = pdf.addPage([pageWidth, pageHeight])
  let y = pageHeight - margin

  const ensureSpace = (needed: number) => {
    if (y - needed < margin) {
      page = pdf.addPage([pageWidth, pageHeight])
      y = pageHeight - margin
    }
  }

  const drawWrapped = (rawText: string, font = regular, size = 10, color = rgb(0.1, 0.1, 0.1)) => {
    const clean = sanitizePdfText(rawText)
    for (const paragraph of clean.split("\n")) {
      if (paragraph.trim().length === 0) {
        ensureSpace(lineHeight)
        y -= lineHeight * 0.7
        continue
      }
      const words = paragraph.split(/\s+/)
      let current = ""
      for (const word of words) {
        const candidate = current ? `${current} ${word}` : word
        if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
          current = candidate
          continue
        }
        if (current) {
          ensureSpace(lineHeight)
          page.drawText(current, { x: margin, y, size, font, color })
          y -= lineHeight
          current = ""
        }
        // Break overlong unbroken tokens (e.g. hashes or URLs) across lines
        let remainder = word
        while (font.widthOfTextAtSize(remainder, size) > maxWidth && remainder.length > 1) {
          let cut = remainder.length - 1
          while (cut > 1 && font.widthOfTextAtSize(remainder.slice(0, cut), size) > maxWidth) {
            cut--
          }
          ensureSpace(lineHeight)
          page.drawText(remainder.slice(0, cut), { x: margin, y, size, font, color })
          y -= lineHeight
          remainder = remainder.slice(cut)
        }
        current = remainder
      }
      if (current) {
        ensureSpace(lineHeight)
        page.drawText(current, { x: margin, y, size, font, color })
        y -= lineHeight
      }
    }
  }

  drawWrapped("CLINICAL ENCOUNTER NOTE (SIGNED)", bold, 14, rgb(0.05, 0.15, 0.25))
  y -= 6

  const metaLines: string[] = [
    `Practice: ${data.practiceName} (${data.practiceId})`,
    `Patient: ${data.patient.firstName} ${data.patient.lastName} | DOB: ${data.patient.birthDate} | ID: ${data.patient.id}`,
    `Encounter Reference: ${data.encounterId}`,
    `Note Revision ID: ${data.noteId} | Revision: ${data.revision}`,
    `Signed By: ${data.signedBy}`,
    `Signed At: ${data.signedAt} (${formatSast(data.signedAt)})`,
    `Filing Status: ${data.filingStatus}`,
  ]
  if (data.amendmentReason) {
    metaLines.push(`Amendment Reason: ${data.amendmentReason}`)
  }
  metaLines.push(`Content SHA-256${data.contentHashFormat ? ` (${data.contentHashFormat})` : ""}: ${data.contentSha256}`)

  for (const line of metaLines) {
    drawWrapped(line, regular, 9, rgb(0.25, 0.25, 0.25))
  }

  y -= 6
  ensureSpace(20)
  page.drawLine({
    start: { x: margin, y },
    end: { x: pageWidth - margin, y },
    thickness: 0.75,
    color: rgb(0.7, 0.7, 0.7),
  })
  y -= 16

  drawWrapped("Clinical Note", bold, 11, rgb(0.05, 0.15, 0.25))
  y -= 4
  drawWrapped(data.text, regular, 10, rgb(0.08, 0.08, 0.08))

  return pdf.save()
}

export interface ChartExportNoteRow {
  id: string
  encounterId: string
  revision: number
  text: string
  consultation: Consultation | null
  amendmentReason: string | null
  signedAt: string
  signedBy: string
  signedById: string
  filingStatus: FilingStatus
  filingUpdatedAt: string | null
  contentSha256: string
}

export interface ChartExportReportRevisionRow {
  reportId: string
  encounterId: string | null
  revision: number
  title: string
  source: string
  reportDate: string
  studyReference: string | null
  siteUrl: string | null
  critical: boolean
  storageKey: string
  mimeType: string
  sizeBytes: number
  sha256: string
  uploadedBy: string
  uploadedAt: string
  action: string | null
  reviewedBy: string | null
  reviewedAt: string | null
  followUp: string | null
  followUpDueAt: string | null
  followUpCompletedAt: string | null
}

export interface ChartExportDisclosureRow {
  requestId: string
  reference: string
  title: string
  category: string
  recipient: string
  state: string
  revision: number
  authority: string | null
  approvedAt: string
  approvedBy: string
  approvalSha256: string
  reportId: string | null
  reportRevision: number | null
  receiptReference: string | null
  decision: string | null
}

export interface ChartExportInput {
  exportedAt: string
  exportedBy: { userId: string; name: string }
  practice: { id: string; name: string }
  patient: Patient
  clinicalSummary: {
    conditions: string[]
    medicines: string[]
    allergies: Chart["allergies"]
    summarySource: string | null
    summaryVerifiedAt: string | null
    verifiedBy: string | null
  }
  signedNotes: ChartExportNoteRow[]
  reportRevisions: ChartExportReportRevisionRow[]
  disclosures: ChartExportDisclosureRow[]
}

export async function buildVerifiedChartExport(
  input: ChartExportInput,
  reportsStorage: ReportStorage,
): Promise<Record<string, unknown>> {
  // Verify original signed note integrity
  const signedNotes = input.signedNotes.map((note) => {
    const computed = noteContentHash(note.text, note.consultation)
    if (computed !== note.contentSha256) {
      throw new HttpError(500, "integrity_error", "Signed clinical note integrity verification failed.")
    }
    return {
      id: note.id,
      encounterId: note.encounterId,
      revision: note.revision,
      status: "signed" as const,
      text: note.text,
      ...(note.consultation ? { consultation: note.consultation, contentHashFormat: "consultation-v1" } : {}),
      amendmentReason: note.amendmentReason,
      signedAt: note.signedAt,
      signedBy: note.signedBy,
      signedById: note.signedById,
      filingStatus: note.filingStatus,
      filingUpdatedAt: note.filingUpdatedAt,
      sha256: note.contentSha256,
      integrityVerified: true,
    }
  })

  // Verify original private report bytes integrity and assemble grouped report history
  const reportsMap = new Map<
    string,
    {
      reportId: string
      encounterId: string | null
      revisions: Array<Record<string, unknown>>
    }
  >()
  const reportOriginals: Array<{ reportId: string; revision: number; contentBase64: string }> = []

  const manifestItems: Array<Record<string, unknown>> = signedNotes.map((n) => ({
    type: "signed_note",
    id: n.id,
    encounterId: n.encounterId,
    revision: n.revision,
    source: n.signedBy,
    recordedAt: n.signedAt,
    sha256: n.sha256,
    integrityVerified: true,
    reference: `/api/encounters/${n.encounterId}/note/export?revision=${n.revision}&format=pdf`,
  }))

  for (const rev of input.reportRevisions) {
    let bytes: Uint8Array
    try {
      bytes = await reportsStorage.get(rev.storageKey)
    } catch {
      throw new HttpError(500, "integrity_error", "Original report file is unavailable for export.")
    }
    const computed = sha256Hex(bytes)
    if (computed !== rev.sha256 || bytes.byteLength !== rev.sizeBytes) {
      throw new HttpError(500, "integrity_error", "Original report file integrity verification failed.")
    }
    reportOriginals.push({ reportId: rev.reportId, revision: rev.revision, contentBase64: Buffer.from(bytes).toString("base64") })

    const downloadPath = `/api/reports/${rev.reportId}/file?revision=${rev.revision}`
    const revEntry = {
      revision: rev.revision,
      title: rev.title,
      source: rev.source,
      reportDate: rev.reportDate,
      studyReference: rev.studyReference,
      siteUrl: rev.siteUrl,
      critical: rev.critical,
      mimeType: rev.mimeType,
      sizeBytes: rev.sizeBytes,
      sha256: rev.sha256,
      integrityVerified: true,
      uploadedBy: rev.uploadedBy,
      uploadedAt: rev.uploadedAt,
      action: rev.action,
      reviewedBy: rev.reviewedBy,
      reviewedAt: rev.reviewedAt,
      followUp: rev.followUp,
      followUpDueAt: rev.followUpDueAt,
      followUpCompletedAt: rev.followUpCompletedAt,
      downloadPath,
    }

    let group = reportsMap.get(rev.reportId)
    if (!group) {
      group = { reportId: rev.reportId, encounterId: rev.encounterId, revisions: [] }
      reportsMap.set(rev.reportId, group)
    }
    group.revisions.push(revEntry)

    manifestItems.push({
      type: "report_original",
      id: rev.reportId,
      revision: rev.revision,
      source: rev.source,
      recordedAt: rev.uploadedAt,
      reportDate: rev.reportDate,
      mimeType: rev.mimeType,
      sizeBytes: rev.sizeBytes,
      sha256: rev.sha256,
      integrityVerified: true,
      reference: downloadPath,
    })
  }

  const reports = Array.from(reportsMap.values())
  const payload = {
    patient: input.patient,
    clinicalSummary: input.clinicalSummary,
    signedNotes,
    reports,
    disclosures: input.disclosures,
  }

  const manifestSha256 = sha256Hex(JSON.stringify(payload))

  return {
    schemaVersion: "1.0",
    exportedAt: input.exportedAt,
    exportedBy: input.exportedBy,
    practice: input.practice,
    ...payload,
    reportOriginals,
    manifest: {
      generatedAt: input.exportedAt,
      signedNoteCount: signedNotes.length,
      reportCount: reports.length,
      reportRevisionCount: input.reportRevisions.length,
      disclosureCount: input.disclosures.length,
      manifestSha256,
      items: manifestItems,
    },
  }
}

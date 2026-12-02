import { HttpError } from "../platform"
import { sha256Hex } from "./common"

export const MAX_REPORT_FILE_BYTES = 10 * 1024 * 1024 // 10 MB

export type AllowedMimeType = "application/pdf" | "image/jpeg" | "image/png"

export interface ValidatedReportFile {
  bytes: Uint8Array
  mimeType: AllowedMimeType
  extension: "pdf" | "jpg" | "png"
  sizeBytes: number
  sha256: string
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const IHDR_TAG = [0x49, 0x48, 0x44, 0x52]
const IEND_TAG = [0x49, 0x45, 0x4e, 0x44]

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false
  }
  return true
}

function containsAscii(bytes: Uint8Array, needle: string, startOffset: number): boolean {
  const from = Math.max(0, startOffset)
  const target = new TextEncoder().encode(needle)
  if (bytes.byteLength - from < target.length) return false
  outer: for (let i = from; i <= bytes.byteLength - target.length; i++) {
    for (let j = 0; j < target.length; j++) {
      if (bytes[i + j] !== target[j]) continue outer
    }
    return true
  }
  return false
}

function isValidPdf(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false
  // %PDF-1.x or %PDF-2.x
  if (
    bytes[0] !== 0x25 || // %
    bytes[1] !== 0x50 || // P
    bytes[2] !== 0x44 || // D
    bytes[3] !== 0x46 || // F
    bytes[4] !== 0x2d || // -
    (bytes[5] !== 0x31 && bytes[5] !== 0x32) || // 1 or 2
    bytes[6] !== 0x2e // .
  ) {
    return false
  }
  // Must have %%EOF near the end of the file (within last 1024 bytes per PDF spec)
  return containsAscii(bytes, "%%EOF", bytes.byteLength - 1024)
}

function isValidPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 33) return false
  if (!startsWithBytes(bytes, PNG_SIGNATURE)) return false
  // First chunk after 8-byte signature must be IHDR (4-byte length at 8..11, "IHDR" at 12..15)
  for (let i = 0; i < 4; i++) {
    if (bytes[12 + i] !== IHDR_TAG[i]) return false
  }
  // Check that an IEND chunk exists near the end
  let hasIend = false
  const searchFrom = Math.max(16, bytes.byteLength - 64)
  for (let i = searchFrom; i <= bytes.byteLength - 4; i++) {
    if (
      bytes[i] === IEND_TAG[0] &&
      bytes[i + 1] === IEND_TAG[1] &&
      bytes[i + 2] === IEND_TAG[2] &&
      bytes[i + 3] === IEND_TAG[3]
    ) {
      hasIend = true
      break
    }
  }
  return hasIend
}

function isValidJpeg(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false
  // SOI marker FF D8 followed by another marker prefix FF (and not FF 00 / FF FF garbage)
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false
  if (bytes[3] === 0x00 || bytes[3] === 0xff) return false
  // Trim optional trailing zero padding, then require EOI marker FF D9
  let end = bytes.byteLength
  while (end > 2 && bytes[end - 1] === 0x00) end--
  if (end < 4) return false
  return bytes[end - 2] === 0xff && bytes[end - 1] === 0xd9
}

function normalizeDeclaredMime(raw: string | undefined): string | null {
  if (!raw) return null
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? ""
  if (!base || base === "application/octet-stream") return null
  if (base === "image/jpg") return "image/jpeg"
  return base
}

export function extensionForMime(mimeType: string): "pdf" | "jpg" | "png" {
  if (mimeType === "application/pdf") return "pdf"
  if (mimeType === "image/jpeg") return "jpg"
  return "png"
}

export function validateReportFile(bytes: Uint8Array, declaredMime?: string): ValidatedReportFile {
  if (bytes.byteLength === 0) {
    throw new HttpError(400, "empty_file", "Uploaded report file is empty.")
  }
  if (bytes.byteLength > MAX_REPORT_FILE_BYTES) {
    throw new HttpError(
      422,
      "file_too_large",
      `Report file exceeds the ${MAX_REPORT_FILE_BYTES / (1024 * 1024)} MB limit.`,
    )
  }

  let detected: AllowedMimeType | null = null
  if (isValidPdf(bytes)) {
    detected = "application/pdf"
  } else if (isValidPng(bytes)) {
    detected = "image/png"
  } else if (isValidJpeg(bytes)) {
    detected = "image/jpeg"
  }

  if (!detected) {
    throw new HttpError(
      422,
      "unsupported_file_type",
      "Only valid PDF, JPEG and PNG files are accepted.",
    )
  }

  const normalizedDeclared = normalizeDeclaredMime(declaredMime)
  if (normalizedDeclared && normalizedDeclared !== detected) {
    throw new HttpError(
      422,
      "mime_mismatch",
      "The file content does not match its declared media type.",
    )
  }

  return {
    bytes,
    mimeType: detected,
    extension: extensionForMime(detected),
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  }
}

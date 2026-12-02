import { createHash } from "node:crypto"
import type { Pool } from "pg"
import type { Actor, Role } from "../../shared/api"
import { audit, HttpError, type Query } from "../platform"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})?$/

const FORBIDDEN_URL_PARAMS = new Set([
  "token",
  "access_token",
  "id_token",
  "auth",
  "authorization",
  "apikey",
  "api_key",
  "key",
  "secret",
  "password",
  "passwd",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "session",
  "sessionid",
  "jwt",
])

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

export function isoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function nullableIso(value: Date | string | null | undefined): string | null {
  return value == null ? null : isoTimestamp(value)
}

export function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}

export function parseUuid(value: unknown, field = "id"): string {
  if (typeof value !== "string" || !UUID_RE.test(value.trim())) {
    throw new HttpError(400, "invalid_id", `Invalid UUID for ${field}.`)
  }
  return value.trim().toLowerCase()
}

export function parseOptionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null
  return parseUuid(value, field)
}

export function parseNonEmptyString(value: unknown, field: string, maxLength = 500): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_input", `${field} must be a string.`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HttpError(422, "invalid_input", `${field} is required.`)
  }
  if (trimmed.length > maxLength) {
    throw new HttpError(422, "invalid_input", `${field} exceeds maximum length of ${maxLength} characters.`)
  }
  return trimmed
}

export function parseOptionalString(value: unknown, field: string, maxLength = 500): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_input", `${field} must be a string.`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > maxLength) {
    throw new HttpError(422, "invalid_input", `${field} exceeds maximum length of ${maxLength} characters.`)
  }
  return trimmed
}

export function parseStringArray(
  value: unknown,
  field: string,
  maxItems = 100,
  maxItemLength = 200,
): string[] {
  if (!Array.isArray(value)) {
    throw new HttpError(400, "invalid_input", `${field} must be an array of strings.`)
  }
  if (value.length > maxItems) {
    throw new HttpError(422, "invalid_input", `${field} cannot exceed ${maxItems} items.`)
  }
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      throw new HttpError(400, "invalid_input", `Every item in ${field} must be a string.`)
    }
    const trimmed = item.trim()
    if (trimmed.length === 0) {
      throw new HttpError(422, "invalid_input", `Items in ${field} cannot be blank.`)
    }
    if (trimmed.length > maxItemLength) {
      throw new HttpError(422, "invalid_input", `An item in ${field} exceeds ${maxItemLength} characters.`)
    }
    result.push(trimmed)
  }
  return result
}

export function parsePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new HttpError(400, "invalid_input", `${field} must be a positive integer.`)
  }
  return value
}

export function parseNullableRevision(value: unknown, field = "revision"): number | null {
  if (value === null || value === undefined) return null
  return parsePositiveInt(value, field)
}

export function parsePositiveIntString(value: string | null, field: string): number {
  if (value === null || !/^[1-9]\d{0,6}$/.test(value.trim())) {
    throw new HttpError(400, "invalid_input", `${field} must be a positive integer.`)
  }
  return Number.parseInt(value.trim(), 10)
}

export function parseBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new HttpError(400, "invalid_input", `${field} must be a boolean.`)
  }
  return value
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(Date.UTC(year, month - 1, day))
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  )
}

export function parseCivilDate(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_input", `${field} must be a YYYY-MM-DD date string.`)
  }
  const trimmed = value.trim()
  const match = CIVIL_DATE_RE.exec(trimmed)
  if (!match) {
    throw new HttpError(422, "invalid_date", `${field} must use YYYY-MM-DD format.`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!isValidCalendarDate(year, month, day)) {
    throw new HttpError(422, "invalid_date", `${field} is not a valid calendar date.`)
  }
  return trimmed
}

export function parseTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_input", `${field} must be an ISO-8601 timestamp.`)
  }
  const trimmed = value.trim()
  if (CIVIL_DATE_RE.test(trimmed)) {
    parseCivilDate(trimmed, field)
    return new Date(`${trimmed}T17:00:00+02:00`).toISOString()
  }
  const match = ISO_DATETIME_RE.exec(trimmed)
  if (!match) {
    throw new HttpError(422, "invalid_timestamp", `${field} must be a valid ISO-8601 timestamp.`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    throw new HttpError(422, "invalid_timestamp", `${field} is not a valid date and time.`)
  }
  const tz = match[8] ?? "+02:00"
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? "00"}${match[7] ? `.${match[7]}` : ""}${tz}`
  const parsed = new Date(normalized)
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(422, "invalid_timestamp", `${field} could not be parsed as a timestamp.`)
  }
  return parsed.toISOString()
}

export function parseOptionalTimestamp(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null
  return parseTimestamp(value, field)
}

export function parseSiteUrl(value: unknown, field = "siteUrl"): string | null {
  const raw = parseOptionalString(value, field, 500)
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new HttpError(422, "invalid_site_url", `${field} must be a valid HTTPS URL.`)
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(422, "invalid_site_url", `${field} must use HTTPS.`)
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(422, "invalid_site_url", "Do not store credentials in imaging portal links.")
  }
  for (const [param] of parsed.searchParams) {
    if (FORBIDDEN_URL_PARAMS.has(param.toLowerCase())) {
      throw new HttpError(
        422,
        "invalid_site_url",
        "Do not store access tokens or credentials in imaging portal links.",
      )
    }
  }
  return parsed.toString()
}

export function hasRole(actor: Actor, role: Role): boolean {
  return actor.roles.includes(role)
}

export async function auditDenial(
  db: Pool,
  actor: Actor,
  resourceType: string,
  resourceId: string,
): Promise<void> {
  await audit(db, actor, "access.denied", resourceType, resourceId)
}

export async function requireRoleAudited(
  db: Pool,
  actor: Actor,
  resourceType: string,
  resourceId: string,
  ...anyOf: Role[]
): Promise<void> {
  if (!anyOf.some((role) => actor.roles.includes(role))) {
    await auditDenial(db, actor, resourceType, resourceId)
    throw new HttpError(403, "forbidden", "Your role cannot perform this action.")
  }
}

export async function requireActiveClinician(
  db: Query,
  practiceId: string,
  userId: string,
  field = "clinicianId",
): Promise<string> {
  const trimmed = parseNonEmptyString(userId, field, 200)
  const result = await db.query<{ user_id: string }>(
    `SELECT user_id
       FROM membership
      WHERE practice_id = $1
        AND user_id = $2
        AND revoked_at IS NULL
        AND 'clinician' = ANY(roles)`,
    [practiceId, trimmed],
  )
  if (!result.rows[0]) {
    throw new HttpError(422, "invalid_clinician", `${field} must be an active clinician in this practice.`)
  }
  return result.rows[0].user_id
}

export async function hasClinicianPatientAccess(
  db: Query,
  practiceId: string,
  clinicianId: string,
  patientId: string,
): Promise<boolean> {
  const result = await db.query<{ allowed: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM encounter
          WHERE practice_id = $1 AND patient_id = $2 AND clinician_id = $3
       )
       OR EXISTS (
         SELECT 1 FROM clinical_report
          WHERE practice_id = $1 AND patient_id = $2 AND assignee_id = $3
       )
       OR EXISTS (
         SELECT 1 FROM scheme_request
          WHERE practice_id = $1 AND patient_id = $2 AND clinician_id = $3
       )
     ) AS allowed`,
    [practiceId, patientId, clinicianId],
  )
  return Boolean(result.rows[0]?.allowed)
}

export function mapPgError(error: unknown): never {
  if (error instanceof HttpError) throw error
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : ""
  if (code === "22P02") {
    throw new HttpError(400, "invalid_input", "Malformed identifier or value.")
  }
  if (code === "23505") {
    throw new HttpError(409, "conflict", "This change conflicts with an existing record.")
  }
  if (code === "23503") {
    throw new HttpError(409, "invalid_reference", "A referenced record does not exist in this practice.")
  }
  if (code === "23514") {
    throw new HttpError(422, "invalid_input", "The submitted values violate a clinical record invariant.")
  }
  throw error
}

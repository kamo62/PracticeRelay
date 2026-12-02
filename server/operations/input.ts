import { HttpError, readJson } from "../platform"

export const practiceTimeZone = "Africa/Johannesburg"

export function invalid(message: string): never {
  throw new HttpError(400, "invalid_input", message)
}

export async function body(request: Request, ...allowed: string[]) {
  const input = await readJson<Record<string, unknown>>(request)
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) invalid("The request contains an unsupported field.")
  }
  return input
}

export function requiredText(value: unknown, field: string, limit: number) {
  if (typeof value !== "string" || value.length > limit || value.includes("\0") || !value.trim()) {
    invalid(`${field} must be non-empty text of at most ${limit} characters.`)
  }
  return value.trim()
}

export function uuid(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value)) {
    invalid(`${field} must be a UUID.`)
  }
  return value.toLowerCase()
}

export function civilDate(value: unknown, field: string) {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) {
    invalid(`${field} must be a valid date in YYYY-MM-DD format.`)
  }
  const date = new Date(`${value}T00:00:00Z`)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    invalid(`${field} must be a valid date in YYYY-MM-DD format.`)
  }
  return value
}

export function instant(value: unknown, field: string) {
  const timestamp = typeof value === "string"
    ? /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
    : null
  if (!timestamp) invalid(`${field} must be an ISO timestamp with its time zone.`)
  civilDate(timestamp[1], field)
  const iso = new Date(timestamp[0]).toISOString()
  if (!/^(?!0000)\d{4}-/.test(iso)) invalid(`${field} is outside the supported date range.`)
  return iso
}

export function orderedRange(startsAt: string, endsAt: string) {
  if (startsAt >= endsAt) invalid("The end time must be after the start time.")
}

export function positiveRevision(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    invalid("revision must be a positive integer.")
  }
  return value
}

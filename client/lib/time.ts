import { formatInTimeZone, fromZonedTime } from "date-fns-tz"

/** The practice day and every displayed time use the practice's civil time zone, whatever the browser is set to. */
export const PRACTICE_TZ = "Africa/Johannesburg"

export function practiceToday(now: Date = new Date()): string {
  return formatInTimeZone(now, PRACTICE_TZ, "yyyy-MM-dd")
}

export function practiceTime(iso: string | Date): string {
  return formatInTimeZone(typeof iso === "string" ? new Date(iso) : iso, PRACTICE_TZ, "HH:mm")
}

export function practiceClock(date: Date): string {
  return formatInTimeZone(date, PRACTICE_TZ, "HH:mm:ss")
}

export function practiceDateTime(iso: string): string {
  return formatInTimeZone(new Date(iso), PRACTICE_TZ, "d MMM yyyy, HH:mm")
}

export function practiceDateOf(iso: string): string {
  return formatInTimeZone(new Date(iso), PRACTICE_TZ, "yyyy-MM-dd")
}

/** Minutes since local midnight in the practice time zone. */
export function practiceMinutes(iso: string | Date): number {
  const [h, m] = formatInTimeZone(typeof iso === "string" ? new Date(iso) : iso, PRACTICE_TZ, "H:m").split(":")
  return Number(h) * 60 + Number(m)
}

/** Combine a practice civil date and a HH:mm time into a UTC ISO instant. */
export function practiceInstant(date: string, time: string): string {
  return fromZonedTime(`${date}T${time}:00`, PRACTICE_TZ).toISOString()
}

/** A `datetime-local` value entered in practice time, as UTC. */
export function practiceLocalToIso(local: string): string {
  return fromZonedTime(local.length === 16 ? `${local}:00` : local, PRACTICE_TZ).toISOString()
}

export function isoToPracticeLocal(iso: string): string {
  return formatInTimeZone(new Date(iso), PRACTICE_TZ, "yyyy-MM-dd'T'HH:mm")
}

export function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function formatDayLong(date: string): string {
  return formatInTimeZone(new Date(`${date}T12:00:00Z`), PRACTICE_TZ, "EEEE d MMMM")
}

export function formatCivilDate(date: string): string {
  return formatInTimeZone(new Date(`${date}T12:00:00Z`), PRACTICE_TZ, "d MMM yyyy")
}

export function minutesToClock(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

export function elapsedMinutes(fromIso: string, now: number): number {
  return Math.max(0, Math.floor((now - new Date(fromIso).getTime()) / 60000))
}

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

export function ageOn(birthDate: string, today: string): number {
  const [by, bm, bd] = birthDate.split("-").map(Number)
  const [ty, tm, td] = today.split("-").map(Number)
  let age = ty! - by!
  if (tm! < bm! || (tm === bm && td! < bd!)) age -= 1
  return age
}

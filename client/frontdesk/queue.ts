import type { Appointment, Day } from "../../shared/api"
import { elapsedMinutes, formatDuration } from "../lib/time"

export type QueueGroup = "late" | "due" | "waiting" | "consult" | "checkout"

export const queueGroupLabel: Record<QueueGroup, string> = {
  late: "Late, not arrived",
  due: "Due in the next 30 minutes",
  waiting: "Waiting",
  consult: "With clinician",
  checkout: "Ready for checkout",
}

const LATE_AFTER_MIN = 5
const DUE_WITHIN_MIN = 30

export function lateMinutes(appointment: Appointment, now: number): number {
  return Math.floor((now - new Date(appointment.startsAt).getTime()) / 60000)
}

/** The waiting board for one day. Due and late rows only make sense on the current practice day. */
export function buildQueue(day: Day, now: number, isToday: boolean): { group: QueueGroup; rows: Appointment[] }[] {
  const by = (status: Appointment["status"]) => day.appointments.filter((a) => a.status === status)
  const booked = isToday ? by("booked") : []
  const late = booked.filter((a) => lateMinutes(a, now) > LATE_AFTER_MIN).sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  const due = booked
    .filter((a) => {
      const m = lateMinutes(a, now)
      return m <= LATE_AFTER_MIN && m >= -DUE_WITHIN_MIN
    })
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  const waiting = by("arrived").sort((a, b) => (a.arrivedAt ?? a.startsAt).localeCompare(b.arrivedAt ?? b.startsAt))
  const consult = by("in_consultation").sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  const checkout = by("ready_for_checkout").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
  return [
    { group: "waiting" as const, rows: waiting },
    { group: "late" as const, rows: late },
    { group: "due" as const, rows: due },
    { group: "consult" as const, rows: consult },
    { group: "checkout" as const, rows: checkout },
  ]
}

/** The next operational step for reception, phrased for the person who has to take it. */
export function nextAction(appointment: Appointment, now: number, clinicianName: string, isToday: boolean): string {
  switch (appointment.status) {
    case "booked": {
      if (!isToday) return "Booked"
      const late = lateMinutes(appointment, now)
      if (late > LATE_AFTER_MIN) return `Late ${formatDuration(late)}. Check in or mark no-show`
      return "Check in on arrival"
    }
    case "arrived":
      return `Waiting for ${clinicianName}`
    case "in_consultation":
      return `In consultation with ${clinicianName}`
    case "ready_for_checkout":
      return "Complete checkout"
    case "closed":
      return "Visit closed"
    case "cancelled":
      return "Cancelled"
    case "no_show":
      return "Did not attend"
  }
}

export function waitText(appointment: Appointment, now: number): string | null {
  if (!appointment.arrivedAt) return null
  return formatDuration(elapsedMinutes(appointment.arrivedAt, now))
}

export function clinicianNameMap(day: Day | null): Map<string, string> {
  return new Map((day?.clinicians ?? []).map((c) => [c.id, c.name]))
}

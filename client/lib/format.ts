import type { Appointment, AppointmentStatus, HandoverStatus, Patient, Profession, Report, Role, SchemeState } from "../../shared/api"

export type Tone = "neutral" | "waiting" | "consult" | "checkout" | "done" | "muted" | "alert" | "info"

export const appointmentStatus: Record<AppointmentStatus, { label: string; tone: Tone }> = {
  booked: { label: "Booked", tone: "neutral" },
  arrived: { label: "Waiting", tone: "waiting" },
  in_consultation: { label: "With clinician", tone: "consult" },
  ready_for_checkout: { label: "Ready for checkout", tone: "checkout" },
  closed: { label: "Closed", tone: "done" },
  cancelled: { label: "Cancelled", tone: "muted" },
  no_show: { label: "No-show", tone: "alert" },
}

export const handoverStatus: Record<HandoverStatus, { label: string; tone: Tone }> = {
  pending: { label: "Not sent to biller", tone: "neutral" },
  exported: { label: "Sent, awaiting biller", tone: "waiting" },
  accepted: { label: "Accepted by biller", tone: "done" },
  failed: { label: "Biller rejected", tone: "alert" },
  uncertain: { label: "Delivery uncertain", tone: "alert" },
}

export const reportStatus: Record<Report["status"], { label: string; tone: Tone }> = {
  unmatched: { label: "Unmatched", tone: "alert" },
  awaiting_review: { label: "Awaiting review", tone: "waiting" },
  reviewed: { label: "Reviewed", tone: "done" },
}

export const schemeState: Record<SchemeState, { label: string; tone: Tone }> = {
  received: { label: "Received", tone: "neutral" },
  verified: { label: "Verified, needs response", tone: "waiting" },
  awaiting_approval: { label: "Awaiting clinician approval", tone: "consult" },
  ready: { label: "Approved, ready to send", tone: "checkout" },
  uncertain: { label: "Send uncertain", tone: "alert" },
  sent: { label: "Sent, awaiting receipt", tone: "waiting" },
  acknowledged: { label: "Receipt confirmed, awaiting decision", tone: "info" },
  resolved: { label: "Resolved", tone: "done" },
  withdrawn: { label: "Withdrawn", tone: "muted" },
}

export const roleLabel: Record<Role, string> = {
  reception: "Reception",
  clinician: "Clinician",
  billing: "Billing",
  finance: "Finance admin",
  intake: "Results intake",
  sender: "Scheme sender",
  manager: "Practice manager",
}

export const ALL_ROLES: Role[] = ["reception", "clinician", "billing", "finance", "intake", "sender", "manager"]
export const professionLabel: Record<Profession, string> = { doctor: "Doctor", dentist: "Dentist" }

export function staffRoles(staff: { roles: Role[]; profession?: Profession | null }): string {
  return staff.roles.map((role) => role === "clinician" ? professionLabel[staff.profession ?? "doctor"] : roleLabel[role]).join(", ")
}

export function patientName(p: Pick<Patient, "firstName" | "lastName">): string {
  return `${p.firstName} ${p.lastName}`
}

export function patientFileName(p: Pick<Patient, "firstName" | "lastName">): string {
  return `${p.lastName.toUpperCase()}, ${p.firstName}`
}

const rand = new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR", minimumFractionDigits: 2 })

export function money(cents: number): string {
  return rand.format(cents / 100)
}

/** Parse a rand amount typed by a person into integer cents, or null when it is not a valid amount. */
export function parseRand(input: string): number | null {
  const cleaned = input.replace(/[R\s]/gi, "").replace(",", ".")
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null
  const [whole, fraction = ""] = cleaned.split(".")
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"))
}

export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2)
}

export function byStart(a: Appointment, b: Appointment) {
  return a.startsAt.localeCompare(b.startsAt)
}

export function shortId(id: string): string {
  return id.slice(0, 8)
}

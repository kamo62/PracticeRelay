import type { Consultation } from "./consultation"

export type Role = "reception" | "clinician" | "billing" | "intake" | "sender" | "manager" | "finance"
export type Profession = "doctor" | "dentist"
export type Actor = {
  userId: string
  name: string
  email: string
  practiceId: string
  practiceName: string
  roles: Role[]
  profession?: Profession | null
}

export type Clinician = { id: string; name: string; profession: Profession }
export type Patient = { id: string; firstName: string; lastName: string; birthDate: string }
export type AppointmentStatus = "booked" | "arrived" | "in_consultation" | "ready_for_checkout" | "closed" | "cancelled" | "no_show"
export type Appointment = {
  id: string
  patient: Patient
  clinicianId: string
  startsAt: string
  endsAt: string
  status: AppointmentStatus
  arrivedAt: string | null
  encounterId: string | null
  revision: number
  updatedAt: string
  updatedBy: string
  updatedByName: string
  walkIn: boolean
}
export type Day = {
  date: string
  clinicians: Clinician[]
  availability: { clinicianId: string; beginsAt: string; endsAt: string }[]
  appointments: Appointment[]
}
export type AppointmentInput = { patientId: string; clinicianId: string; startsAt: string; endsAt: string }
export type ChargeLine = { description: string; amountCents: number; code?: string }
export type HandoverStatus = "pending" | "exported" | "accepted" | "failed" | "uncertain"
export type Charge = {
  visitId: string
  reference: string
  revision: number
  lines: ChargeLine[]
  status: HandoverStatus
  invoiceReference: string | null
}

export type PaymentMethod = "cash" | "card" | "eft" | "biller"
export type FinanceEntryInput = { requestId: string } & (
  | { kind: "payment" | "refund"; amountCents: number; method: PaymentMethod; reference?: string; reason?: string }
  | { kind: "reversal"; reversesEntryId: string; reason: string }
)
export type FinanceEntry = {
  id: string
  kind: FinanceEntryInput["kind"]
  method: PaymentMethod
  amountCents: number
  reference: string | null
  reason: string | null
  reversesEntryId: string | null
  recordedAt: string
  recordedBy: string
}
export type FinanceAccount = {
  encounterId: string
  patientName: string
  providerName: string
  profession: Profession
  serviceDate: string
  revision: number
  acceptedRevision: number | null
  status: HandoverStatus
  invoiceReference: string | null
  approvedCents: number
  invoicedCents: number | null
  receivedCents: number
  balanceCents: number | null
}
export type FinanceDay = {
  accounts: FinanceAccount[]
  totals: Record<PaymentMethod, number>
}

export type FilingStatus = "pending" | "failed" | "confirmed"
export type Note = {
  id: string
  encounterId: string
  text: string
  consultation?: Consultation | null
  visitDate?: string
  revision: number
  status: "draft" | "signed"
  amendmentReason: string | null
  signedAt: string | null
  signedBy: string | null
  filingStatus: FilingStatus | null
}
export type Chart = {
  patient: Patient
  conditions: string[]
  medicines: string[]
  allergies: { status: "unknown" | "none" | "recorded"; items: string[] }
  summarySource: string | null
  summaryVerifiedAt: string | null
  notes: Note[]
  reports: Report[]
}
export type Report = {
  id: string
  patientId: string | null
  patientName: string | null
  encounterId: string | null
  revision: number
  title: string
  source: string
  reportDate: string
  studyReference: string | null
  siteUrl: string | null
  assigneeId: string | null
  dueAt: string | null
  status: "unmatched" | "awaiting_review" | "reviewed"
  critical: boolean
  action: string | null
  followUp: string | null
  followUpDueAt: string | null
  followUpCompletedAt: string | null
  hasFile: boolean
}
export type ExpectedResult = {
  id: string
  patientId: string
  patientName?: string
  test: string
  dueAt: string
  assigneeId: string
  reportId: string | null
}
export type SchemeState = "received" | "verified" | "awaiting_approval" | "ready" | "uncertain" | "sent" | "acknowledged" | "resolved" | "withdrawn"
export type SchemeResponse = {
  revision: number
  recipient: string
  body: string
  reportId: string | null
  reportRevision: number | null
  authority: string | null
  approvedAt: string | null
}
export type SchemeRequest = {
  id: string
  patientId: string
  patientName?: string
  reference: string
  title: string
  category: "authorisation" | "benefit" | "claim" | "appeal"
  recipient: string
  dueAt: string
  clinicianId: string | null
  state: SchemeState
  receiptReference: string | null
  decision: string | null
  responseRevision?: number
  response?: SchemeResponse | null
}
export type ApiError = { code: string; message: string; candidates?: Patient[] }

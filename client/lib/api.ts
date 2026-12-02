import type {
  Actor,
  Appointment,
  AppointmentInput,
  Charge,
  ChargeLine,
  Chart,
  Clinician,
  Day,
  ExpectedResult,
  FinanceAccount,
  FinanceDay,
  FinanceEntry,
  FinanceEntryInput,
  Note,
  Patient,
  Profession,
  Report,
  Role,
  SchemeRequest,
} from "../../shared/api"
import type { Consultation } from "../../shared/consultation"
import { recordingDisclosureVersion, type RecordingStatus } from "../../shared/recording"

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: unknown = null,
  ) {
    super(message)
  }
}

export const SESSION_EVENT = "practicerelay:session"

export async function toApiError(response: Response): Promise<ApiError> {
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
  const code = typeof record.code === "string" ? record.code : `http_${response.status}`
  const message =
    typeof record.message === "string"
      ? record.message
      : response.status >= 500
        ? "The server could not complete the request. Try again."
        : "The request was not accepted."
  return new ApiError(response.status, code, message, body)
}

export function networkError(): ApiError {
  return new ApiError(0, "network", "The server could not be reached. Check the connection and try again.")
}

/** Tell the app shell that the session ended or needs MFA, so it can show the sign-in flow. */
export function reportSessionProblem(error: ApiError) {
  if (error.status === 401 || error.code === "mfa_required") {
    window.dispatchEvent(new CustomEvent(SESSION_EVENT, { detail: error.code }))
  }
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } }
  if (body instanceof FormData) {
    init.body = body
  } else if (body instanceof Blob) {
    init.body = body
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    ;(init.headers as Record<string, string>)["Content-Type"] = "application/json"
  }
  let response: Response
  try {
    response = await fetch(path, init)
  } catch {
    throw networkError()
  }
  if (!response.ok) {
    const error = await toApiError(response)
    reportSessionProblem(error)
    throw error
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

const q = encodeURIComponent

export const api = {
  session: () => request<{ actor: Actor }>("GET", "/api/session"),

  // Team
  members: () =>
    request<{ members: { userId: string; name: string; roles: Role[]; profession?: Profession | null; revoked: boolean }[] }>("GET", "/api/team/members"),
  invite: (input: { email: string; name: string; roles: Role[]; profession?: Profession }) =>
    request<{ token: string }>("POST", "/api/team/invitations", input),
  acceptInvitation: (input: { token: string; password: string }) =>
    request<{ accepted: true }>("POST", "/api/invitations/accept", input),
  revoke: (userId: string) => request<{ revoked: true }>("POST", `/api/team/members/${q(userId)}/revoke`, {}),

  // Diary
  setAvailability: (input: { date: string; clinicianId: string; beginsAt: string; endsAt: string }) =>
    request<Day>("PUT", "/api/day/availability", input),
  clinicians: () => request<{ clinicians: Clinician[] }>("GET", "/api/clinicians"),
  searchPatients: (query: string) => request<{ patients: Patient[] }>("GET", `/api/patients?query=${q(query)}`),
  registerPatient: (input: { firstName: string; lastName: string; birthDate: string; confirmDistinct?: boolean }) =>
    request<Patient>("POST", "/api/patients", input),
  book: (input: AppointmentInput) => request<Appointment>("POST", "/api/appointments", input),
  updateAppointment: (
    id: string,
    input: { revision: number; startsAt?: string; endsAt?: string; clinicianId?: string; status?: "cancelled" | "no_show" },
  ) => request<Appointment>("PATCH", `/api/appointments/${q(id)}`, input),
  walkIn: (input: AppointmentInput & { identityConfirmed: true; requestId: string }) =>
    request<Appointment>("POST", "/api/appointments/walk-in", input),
  checkIn: (id: string) => request<Appointment>("POST", `/api/appointments/${q(id)}/check-in`, { identityConfirmed: true }),
  startVisit: (id: string) => request<Appointment>("POST", `/api/appointments/${q(id)}/start`, {}),
  endVisit: (id: string) => request<Appointment>("POST", `/api/appointments/${q(id)}/end`, {}),
  closeVisit: (id: string) => request<Appointment>("POST", `/api/appointments/${q(id)}/close`, {}),

  // Charges and checkout
  charge: (encounterId: string) => request<{ charge: Charge | null }>("GET", `/api/encounters/${q(encounterId)}/charge`),
  approveCharge: (encounterId: string, input: { revision: number | null; lines: ChargeLine[]; reason?: string }) =>
    request<Charge>("PUT", `/api/encounters/${q(encounterId)}/charge`, input),
  checkout: () => request<{ items: { appointment: Appointment; charge: Charge | null }[] }>("GET", "/api/checkout"),
  handoverFileUrl: (encounterId: string) => `/api/encounters/${q(encounterId)}/handover/file`,
  recordHandover: (
    encounterId: string,
    input: { revision: number; status: "exported" | "accepted" | "failed" | "uncertain"; invoiceReference?: string },
  ) => request<Charge>("POST", `/api/encounters/${q(encounterId)}/handover`, input),

  financeDay: (date: string, view: "open" | "service") => request<FinanceDay>("GET", `/api/finance?date=${q(date)}&view=${view}`),
  financeAccount: (encounterId: string) =>
    request<{ account: FinanceAccount; entries: FinanceEntry[] }>("GET", `/api/finance/accounts/${q(encounterId)}`),
  recordFinanceEntry: (encounterId: string, input: FinanceEntryInput) =>
    request<FinanceEntry>("POST", `/api/finance/accounts/${q(encounterId)}/entries`, input),
  receiptUrl: (id: string) => `/api/finance/entries/${q(id)}/receipt`,

  // Clinical record
  confirmIdentity: (encounterId: string, input: { firstName: string; lastName: string; birthDate: string }) =>
    request<{ confirmed: true }>("POST", `/api/encounters/${q(encounterId)}/identity`, input),
  chart: (patientId: string) => request<Chart>("GET", `/api/patients/${q(patientId)}/chart`),
  appointmentChart: (id: string) => request<Chart>("GET", `/api/appointments/${q(id)}/chart`),
  chartExportUrl: (patientId: string) => `/api/patients/${q(patientId)}/chart/export`,
  updateSummary: (
    patientId: string,
    input: Pick<Chart, "conditions" | "medicines" | "allergies"> & { summarySource: string },
  ) => request<Chart>("PUT", `/api/patients/${q(patientId)}/summary`, input),
  note: (encounterId: string) =>
    request<{ note: Note | null; identityConfirmed: boolean }>("GET", `/api/encounters/${q(encounterId)}/note`),
  saveNote: (encounterId: string, input: { revision: number | null; amendmentReason?: string } & ({ text: string } | { consultation: Consultation })) =>
    request<Note>("PUT", `/api/encounters/${q(encounterId)}/note`, input),
  signNote: (encounterId: string, revision: number) =>
    request<Note>("POST", `/api/encounters/${q(encounterId)}/note/sign`, { revision }),
  fileNote: (encounterId: string, input: { revision: number; status: "failed" | "confirmed"; reason?: string }) =>
    request<Note>("POST", `/api/encounters/${q(encounterId)}/note/filing`, input),
  recording: (encounterId: string) => request<RecordingStatus>("GET", `/api/encounters/${q(encounterId)}/recording`),
  setRecordingConsent: (encounterId: string, status: NonNullable<RecordingStatus["consent"]>["status"]) =>
    request<RecordingStatus>("PUT", `/api/encounters/${q(encounterId)}/recording/consent`, { status, disclosureVersion: recordingDisclosureVersion }),
  saveRecording: (encounterId: string, consentId: string, audio: Blob) =>
    request<RecordingStatus>("PUT", `/api/encounters/${q(encounterId)}/recording/${q(consentId)}`, audio),
  loadRecording: async (encounterId: string) => {
    const response = await fetch(`/api/encounters/${q(encounterId)}/recording/file`, { cache: "no-store" })
    if (!response.ok) {
      const error = await toApiError(response)
      reportSessionProblem(error)
      throw error
    }
    return response.blob()
  },
  noteExportUrl: (encounterId: string, revision: number, format: "pdf" | "text") =>
    `/api/encounters/${q(encounterId)}/note/export?revision=${revision}&format=${format}`,

  // Results
  reports: () => request<{ reports: Report[]; expected: ExpectedResult[] }>("GET", "/api/reports"),
  uploadReport: (form: FormData) => request<Report>("POST", "/api/reports", form),
  fileReport: (
    id: string,
    input: { patientId: string; encounterId?: string; assigneeId: string; dueAt: string; revision: number },
  ) => request<Report>("POST", `/api/reports/${q(id)}/file`, input),
  reportFileUrl: (id: string, revision: number) => `/api/reports/${q(id)}/file?revision=${revision}`,
  reviewReport: (id: string, input: { revision: number; action: string; followUp?: string; followUpDueAt?: string }) =>
    request<Report>("POST", `/api/reports/${q(id)}/review`, input),
  completeFollowUp: (id: string, revision: number) =>
    request<Report>("POST", `/api/reports/${q(id)}/follow-up`, { revision }),
  expectResult: (input: { patientId: string; test: string; dueAt: string; assigneeId: string }) =>
    request<ExpectedResult>("POST", "/api/results/expected", input),
  matchExpected: (id: string, reportId: string) =>
    request<ExpectedResult>("PATCH", `/api/results/expected/${q(id)}`, { reportId }),

  // Scheme requests
  scheme: () => request<{ requests: SchemeRequest[] }>("GET", "/api/scheme"),
  createScheme: (input: Pick<SchemeRequest, "patientId" | "reference" | "title" | "category" | "recipient" | "dueAt">) =>
    request<SchemeRequest>("POST", "/api/scheme", input),
  verifyScheme: (id: string, input: { clinicianId: string; recipient: string }) =>
    request<SchemeRequest>("POST", `/api/scheme/${q(id)}/verify`, { verified: true, ...input }),
  saveSchemeResponse: (
    id: string,
    input: { revision: number | null; body: string; reportId?: string; reportRevision?: number; authority?: string },
  ) => request<SchemeRequest>("PUT", `/api/scheme/${q(id)}/response`, input),
  approveScheme: (id: string, revision: number) =>
    request<SchemeRequest>("POST", `/api/scheme/${q(id)}/approve`, { revision }),
  sendScheme: (id: string, input: { revision: number; outcome: "sent" | "uncertain" }) =>
    request<SchemeRequest>("POST", `/api/scheme/${q(id)}/send`, input),
  reconcileScheme: (
    id: string,
    input: { revision: number; receiptReference?: string; decision?: string; reopen?: boolean; withdraw?: boolean },
  ) => request<SchemeRequest>("POST", `/api/scheme/${q(id)}/reconcile`, input),
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return "Something went wrong. Try again."
}

import { HttpError, type Context } from "./platform"
import { handleRecording } from "./clinical/recording"
import {
  confirmEncounterIdentity,
  exportEncounterNote,
  exportPatientChart,
  getEncounterNote,
  getPatientChart,
  previewAppointmentChart,
  saveEncounterNote,
  signEncounterNote,
  updateNoteFiling,
  updatePatientSummary,
} from "./clinical/chart"
import {
  completeReportFollowUp,
  createExpectedResult,
  downloadReportFile,
  fileOrReassignReport,
  listReports,
  matchExpectedResult,
  reviewReport,
  uploadReport,
} from "./clinical/reports"
import {
  approveSchemeResponse,
  createSchemeRequest,
  listSchemeRequests,
  reconcileSchemeRequest,
  saveSchemeResponse,
  sendSchemeResponse,
  verifySchemeRequest,
} from "./clinical/scheme"

function parseSegments(pathname: string): string[] {
  const raw = pathname.replace(/\/+$/, "").split("/").filter(Boolean)
  try {
    return raw.map((part) => decodeURIComponent(part))
  } catch {
    throw new HttpError(400, "invalid_path", "Malformed URL path encoding.")
  }
}

export async function handleClinical(
  request: Request,
  context: Context,
): Promise<Response | undefined> {
  const url = new URL(request.url)
  const segments = parseSegments(url.pathname)
  if (segments[0] !== "api") return undefined

  const method = request.method.toUpperCase()
  const [, resource, p1, p2, p3] = segments

  // Encounter identity & clinical note routes
  if (resource === "encounters" && p1) {
    if (p2 === "recording" && segments.length <= 5) return handleRecording(request, context, p1, p3)
    if (segments.length === 4 && p2 === "identity" && method === "POST") {
      return confirmEncounterIdentity(request, context, p1)
    }
    if (segments.length === 4 && p2 === "note") {
      if (method === "GET") return getEncounterNote(context, p1)
      if (method === "PUT") return saveEncounterNote(request, context, p1)
    }
    if (segments.length === 5 && p2 === "note") {
      if (p3 === "sign" && method === "POST") return signEncounterNote(request, context, p1)
      if (p3 === "filing" && method === "POST") return updateNoteFiling(request, context, p1)
      if (p3 === "export" && method === "GET") return exportEncounterNote(request, context, p1)
    }
    return undefined
  }

  // Longitudinal patient chart & summary routes
  if (resource === "appointments" && p1 && segments.length === 4 && p2 === "chart" && method === "GET") {
    return previewAppointmentChart(context, p1)
  }
  if (resource === "patients" && p1) {
    if (segments.length === 4 && p2 === "chart" && method === "GET") {
      return getPatientChart(context, p1)
    }
    if (segments.length === 4 && p2 === "summary" && method === "PUT") {
      return updatePatientSummary(request, context, p1)
    }
    if (segments.length === 5 && p2 === "chart" && p3 === "export" && method === "GET") {
      return exportPatientChart(context, p1)
    }
    return undefined
  }

  // Private clinical reports & review queue routes
  if (resource === "reports") {
    if (segments.length === 2) {
      if (method === "GET") return listReports(context)
      if (method === "POST") return uploadReport(request, context)
    }
    if (segments.length === 4 && p1) {
      if (p2 === "file") {
        if (method === "POST") return fileOrReassignReport(request, context, p1)
        if (method === "GET") return downloadReportFile(request, context, p1)
      }
      if (p2 === "review" && method === "POST") {
        return reviewReport(request, context, p1)
      }
      if (p2 === "follow-up" && method === "POST") {
        return completeReportFollowUp(request, context, p1)
      }
    }
    return undefined
  }

  // Expected results tracking routes
  if (resource === "results" && p1 === "expected") {
    if (segments.length === 3 && method === "POST") {
      return createExpectedResult(request, context)
    }
    if (segments.length === 4 && p2 && method === "PATCH") {
      return matchExpectedResult(request, context, p2)
    }
    return undefined
  }

  // Bounded synthetic medical-aid scheme information request routes
  if (resource === "scheme") {
    if (segments.length === 2) {
      if (method === "GET") return listSchemeRequests(context)
      if (method === "POST") return createSchemeRequest(request, context)
    }
    if (segments.length === 4 && p1) {
      if (p2 === "verify" && method === "POST") return verifySchemeRequest(request, context, p1)
      if (p2 === "response" && method === "PUT") return saveSchemeResponse(request, context, p1)
      if (p2 === "approve" && method === "POST") return approveSchemeResponse(request, context, p1)
      if (p2 === "send" && method === "POST") return sendSchemeResponse(request, context, p1)
      if (p2 === "reconcile" && method === "POST") return reconcileSchemeRequest(request, context, p1)
    }
    return undefined
  }

  return undefined
}

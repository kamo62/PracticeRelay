import type { Pool } from "pg"
import { actorFor, createAuth, handleAuth } from "./auth"
import { handleClinical } from "./clinical"
import { handleFinance } from "./finance"
import { handleOperations } from "./operations"
import { audit, HttpError, type ReportStorage } from "./platform"
import { acceptInvite, handleTeam } from "./team"

export function createApp(db: Pool, options: { baseURL: string; secret: string; reports: ReportStorage; pocSignIn?: boolean }) {
  const auth = createAuth(db, options.baseURL, options.secret, options.pocSignIn)

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const { pathname } = url
    const correlationId = crypto.randomUUID()
    let actor: Awaited<ReturnType<typeof actorFor>> | undefined
    try {
      if (!pathname.startsWith("/api/")) throw new HttpError(404, "not_found", "Page unavailable.")
      const origin = request.headers.get("origin")
      if (!["GET", "HEAD"].includes(request.method) && origin && origin !== options.baseURL) {
        throw new HttpError(403, "invalid_origin", "Open PracticeRelay directly to continue.")
      }
      if (pathname.startsWith("/api/auth/")) return await handleAuth(auth, request, pathname)
      if (pathname === "/api/invitations/accept" && request.method === "POST") return await acceptInvite(request, db, auth)

      actor = await actorFor(auth, db, request)
      if (pathname === "/api/session" && request.method === "GET") return Response.json({ actor })

      const context = { db, actor, reports: options.reports }
      const response = await handleTeam(request, context, pathname)
        ?? await handleFinance(request, context, url)
        ?? await handleOperations(request, context)
        ?? await handleClinical(request, context)
      if (response) return response
      throw new HttpError(404, "not_found", "The requested action is unavailable.")
    } catch (error) {
      if (actor && error instanceof HttpError && [403, 404].includes(error.status)) {
        const area = pathname.split("/")[2]
        const resource = ["day", "appointments", "patients", "clinicians", "encounters", "checkout", "reports", "results", "scheme", "team", "finance"].includes(area)
          ? area : "api"
        await audit(db, actor, "access_denied", resource, correlationId).catch(() => {
          console.error("audit_write_failed", correlationId)
        })
      }
      if (error instanceof HttpError) {
        return Response.json({ code: error.code, message: error.message, ...error.details }, { status: error.status })
      }
      console.error("request_failed", correlationId, error instanceof Error ? error.name : "unknown_error")
      return Response.json({
        code: "unexpected_error",
        message: `Something went wrong. Reference: ${correlationId}`,
      }, { status: 500 })
    }
  }

  return { fetch, auth }
}

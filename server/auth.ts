import { createHmac } from "node:crypto"
import { betterAuth } from "better-auth"
import { twoFactor } from "better-auth/plugins"
import type { Pool } from "pg"
import type { Actor } from "../shared/api"
import { HttpError, type Query } from "./platform"

export function createAuth(db: Pool, baseURL: string, secret: string, pocSignIn = false) {
  return betterAuth({
    appName: "PracticeRelay",
    baseURL,
    // Password-only session cookies must be unusable when MFA is required.
    secret: pocSignIn ? createHmac("sha256", secret).update("PracticeRelay POC sign-in").digest("hex") : secret,
    database: db,
    telemetry: { enabled: false },
    emailAndPassword: { enabled: true, autoSignIn: false, minPasswordLength: pocSignIn ? 5 : 12 },
    plugins: pocSignIn ? [] : [twoFactor({ issuer: "PracticeRelay" })],
    session: { expiresIn: 8 * 60 * 60, updateAge: 15 * 60 },
  })
}

export type Auth = ReturnType<typeof createAuth>

export async function actorFor(auth: Auth, db: Query, request: Request): Promise<Actor> {
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  })
  if (!session) throw new HttpError(401, "unauthenticated", "Sign in to continue.")
  if (auth.options.plugins.some((plugin) => plugin.id === "two-factor") &&
      !("twoFactorEnabled" in session.user && session.user.twoFactorEnabled)) {
    throw new HttpError(403, "mfa_required", "Set up your authenticator before opening the practice.")
  }

  const { rows: [membership] } = await db.query<Pick<Actor, "practiceId" | "practiceName" | "roles" | "profession">>(
    `SELECT p.id AS "practiceId", p.name AS "practiceName", m.roles,
       CASE WHEN 'clinician' = ANY(m.roles) THEN COALESCE(m.profession, 'doctor') END AS profession
     FROM membership m JOIN practice p ON p.id = m.practice_id
     WHERE m.user_id = $1 AND m.revoked_at IS NULL`,
    [session.user.id],
  )
  if (!membership) throw new HttpError(403, "access_revoked", "No active practice membership.")
  return { userId: session.user.id, name: session.user.name, email: session.user.email, ...membership }
}

// Exposing only the intended auth routes keeps registration behind invitations.
const publicAuthRoutes = new Set([
  "GET /api/auth/get-session",
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-out",
  "POST /api/auth/two-factor/enable",
  "POST /api/auth/two-factor/verify-totp",
  "POST /api/auth/two-factor/verify-backup-code",
])

export function handleAuth(auth: Auth, request: Request, path: string) {
  if (!publicAuthRoutes.has(`${request.method} ${path}`)) {
    throw new HttpError(404, "not_found", "The requested action is unavailable.")
  }
  return auth.handler(request)
}

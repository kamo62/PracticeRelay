import { createHash, randomBytes } from "node:crypto"
import type { Pool } from "pg"
import type { Profession, Role } from "../shared/api"
import type { Auth } from "./auth"
import { audit, HttpError, one, readJson, requireRole, transaction, type Context } from "./platform"

const availableRoles: Role[] = ["reception", "clinician", "billing", "intake", "sender", "manager", "finance"]

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex")
}

type Invitation = { practice_id: string; email: string; name: string; roles: Role[]; profession: Profession | null; invited_by: string }

const activeInvitation = `SELECT practice_id, email, name, roles, profession, invited_by FROM invitation
  WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()`

export async function acceptInvite(request: Request, db: Pool, auth: Auth) {
  const { token, password } = await readJson<{ token: unknown; password: unknown }>(request)
  if (typeof token !== "string" || !/^[\w-]{43}$/.test(token) ||
      typeof password !== "string" || password.length < 12 || password.length > 128) {
    throw new HttpError(400, "invalid_invite", "Enter your invitation code and a password of 12–128 characters.")
  }

  const hash = digest(token)
  const proposed = await one<Invitation>(db, activeInvitation, [hash])
  const authContext = await auth.$context
  let accountOwner = await authContext.internalAdapter.findUserByEmail(proposed.email, { includeAccounts: true })
  if (!accountOwner) {
    await auth.api.signUpEmail({
      body: { email: proposed.email, name: proposed.name, password },
    })
    accountOwner = await authContext.internalAdapter.findUserByEmail(proposed.email, { includeAccounts: true })
  }
  const account = accountOwner?.accounts.find((item) => item.providerId === "credential")
  if (!accountOwner || !account?.password ||
      !await authContext.password.verify({ hash: account.password, password })) {
    throw new HttpError(409, "account_exists", "This invitation is associated with an existing account.")
  }
  const userId = accountOwner.user.id

  await transaction(db, async (tx) => {
    const invitation = await one<Invitation>(tx, `${activeInvitation} FOR UPDATE`, [hash])
    await tx.query("INSERT INTO membership (practice_id, user_id, name, roles, profession) VALUES ($1, $2, $3, $4, $5)",
      [invitation.practice_id, userId, invitation.name, invitation.roles, invitation.profession])
    await tx.query("UPDATE invitation SET consumed_at = now() WHERE token_hash = $1", [hash])
    await tx.query(
      `INSERT INTO audit_event (practice_id, actor_id, action, resource_type, resource_id)
       VALUES ($1, $2, 'accept_invitation', 'membership', $3)`,
      [invitation.practice_id, invitation.invited_by, userId],
    )
  })
  return Response.json({ accepted: true })
}

export async function handleTeam(request: Request, { db, actor }: Context, path: string) {
  if (!path.startsWith("/api/team/")) return
  requireRole(actor, "manager")

  if (path === "/api/team/members" && request.method === "GET") {
    const { rows: members } = await db.query(
      `SELECT user_id AS "userId", name, roles, revoked_at IS NOT NULL AS revoked,
         CASE WHEN 'clinician' = ANY(roles) THEN COALESCE(profession, 'doctor') END AS profession
       FROM membership WHERE practice_id = $1 ORDER BY name`, [actor.practiceId],
    )
    return Response.json({ members })
  }

  if (path === "/api/team/invitations" && request.method === "POST") {
    const body = await readJson<{ email?: unknown; name?: unknown; roles?: unknown; profession?: unknown }>(request)
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : ""
    const name = typeof body.name === "string" ? body.name.trim() : ""
    const roles = body.roles
    if (!/^[^@\s]+@[^@\s]+\.test$/.test(email) || email.length > 254 || !name || name.length > 120 ||
        !Array.isArray(roles) || !roles.length || !roles.every((role) => availableRoles.includes(role))) {
      throw new HttpError(400, "invalid_invite", "Use a synthetic .test email, name and at least one role.")
    }
    const profession = body.profession ?? null
    if (profession !== null && (!roles.includes("clinician") || (profession !== "doctor" && profession !== "dentist"))) {
      throw new HttpError(400, "invalid_invite", "Choose a valid profession for clinical staff.")
    }

    const token = randomBytes(32).toString("base64url")
    await transaction(db, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [email])
      const member = await tx.query(
        `SELECT 1 FROM "user" u JOIN membership m ON m.user_id = u.id WHERE u.email = $1`, [email],
      )
      if (member.rowCount) throw new HttpError(409, "account_exists", "That account already belongs to a practice.")
      await tx.query(
        `UPDATE invitation SET consumed_at = now()
         WHERE email = $1 AND consumed_at IS NULL AND (practice_id = $2 OR expires_at <= now())`,
        [email, actor.practiceId],
      )
      const created = await tx.query(
        `INSERT INTO invitation (token_hash, practice_id, email, name, roles, profession, invited_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [digest(token), actor.practiceId, email, name, Array.from(new Set(roles)), profession, actor.userId],
      )
      if (!created.rowCount) throw new HttpError(409, "invitation_exists", "That email already has an invitation.")
      await audit(tx, actor, "create_invitation", "team", actor.practiceId)
    })
    return Response.json({ token }, { status: 201 })
  }

  const revoke = /^\/api\/team\/members\/([\w-]{1,120})\/revoke$/.exec(path)
  if (revoke && request.method === "POST") {
    const userId = revoke[1]
    if (userId === actor.userId) throw new HttpError(409, "revoke_self", "Another manager must revoke your access.")
    await transaction(db, async (tx) => {
      const member = await one<{ revoked_at: Date | null }>(tx,
        "SELECT revoked_at FROM membership WHERE practice_id = $1 AND user_id = $2 FOR UPDATE", [actor.practiceId, userId])
      if (member.revoked_at) return
      await tx.query("UPDATE membership SET revoked_at = now() WHERE practice_id = $1 AND user_id = $2", [actor.practiceId, userId])
      await tx.query('DELETE FROM "session" WHERE "userId" = $1', [userId])
      await audit(tx, actor, "revoke_access", "membership", userId)
    })
    return Response.json({ revoked: true })
  }
}

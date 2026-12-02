import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { database } from "../server/config"
import { createApp } from "../server/app"
import { privateReports, reportScanner } from "../server/report-storage"
import { migrate } from "../scripts/migrate"
import { client, demoPassword, enroll, memoryReports, namedUser, origin, totp } from "./http-fixture"

const url = process.env.TEST_DATABASE_URL
const db = url ? database(url) : undefined

beforeAll(async () => {
  if (!db) throw new Error("Run bun run test with a dedicated local PostgreSQL connection.")
  const app = createApp(db, { baseURL: origin, secret: randomBytes(32).toString("hex"), reports: memoryReports() })
  await migrate(db, app.auth)
})

afterAll(async () => {
  await db?.end()
})

test("an invited staff member enrols with MFA and an active session is revoked", async () => {
  const app = createApp(db!, { baseURL: origin, secret: randomBytes(32).toString("hex"), reports: memoryReports() })
  const { rows: [practice] } = await db!.query<{ id: string }>("INSERT INTO practice(name) VALUES ('Synthetic practice') RETURNING id")
  await namedUser(db!, app, practice.id, "manager@platform.test", "Mpho Manager", ["manager"])
  const manager = client(app)
  const member = client(app)

  expect((await manager("/api/session")).status).toBe(401)
  await enroll(manager, "manager@platform.test")
  expect((await manager("/api/auth/sign-up/email", "POST", {
    email: "public@platform.test", name: "Public Signup", password: demoPassword,
  })).status).toBe(404)

  const invite = await manager("/api/team/invitations", "POST", {
    name: "Neo Reception", email: "reception@platform.test", roles: ["reception"],
  })
  expect(invite.status).toBe(201)
  const { token } = await invite.json() as { token: string }
  expect((await member("/api/invitations/accept", "POST", { token, password: demoPassword })).status).toBe(200)
  expect((await member("/api/invitations/accept", "POST", { token, password: demoPassword })).status).toBe(404)

  const totpURI = await enroll(member, "reception@platform.test")
  expect((await member("/api/team/members")).status).toBe(403)

  const secondLogin = client(app)
  const challenge = await secondLogin("/api/auth/sign-in/email", "POST", {
    email: "reception@platform.test", password: demoPassword,
  })
  expect(challenge.status).toBe(200)
  expect(await challenge.json()).toMatchObject({ twoFactorRedirect: true })
  expect((await secondLogin("/api/session")).status).toBe(401)
  expect((await secondLogin("/api/auth/two-factor/verify-totp", "POST", { code: totp(totpURI) })).status).toBe(200)
  const session = await secondLogin("/api/session")
  const { actor } = await session.json() as { actor: { userId: string; practiceId: string } }
  expect(actor.practiceId).toBe(practice.id)

  const denied = await manager(`/api/team/members/${actor.userId}/revoke`, "POST", {}, { Origin: "http://untrusted.test" })
  expect(denied.status).toBe(403)
  expect((await manager(`/api/team/members/${actor.userId}/revoke`, "POST", {})).status).toBe(200)
  expect((await member("/api/session")).status).toBe(401)
  expect((await secondLogin("/api/session")).status).toBe(401)
})

test("local POC sign-in uses a password and its sessions cannot open the MFA app", async () => {
  const options = { baseURL: origin, secret: randomBytes(32).toString("hex"), reports: memoryReports() }
  const strict = createApp(db!, options)
  const poc = createApp(db!, { ...options, pocSignIn: true })
  const { rows: [practice] } = await db!.query<{ id: string }>("INSERT INTO practice(name) VALUES ('Synthetic POC') RETURNING id")
  const email = "finance@poc.test"
  const userId = await namedUser(db!, strict, practice.id, email, "POC Finance", ["finance"])
  await enroll(client(strict), email)

  const browser = client(poc)
  expect((await browser("/api/session")).status).toBe(401)
  expect((await browser("/api/auth/sign-in/email", "POST", { email, password: "wrong" })).status).toBe(401)
  const login = await browser("/api/auth/sign-in/email", "POST", { email, password: demoPassword })
  expect(login.status).toBe(200)
  expect(await login.json()).toHaveProperty("user.id", userId)
  const session = await browser("/api/session")
  expect(session.status).toBe(200)
  expect(await session.json()).toMatchObject({ actor: { userId, practiceId: practice.id, roles: ["finance"] } })
  expect((await browser("/api/team/members")).status).toBe(403)
  expect((await browser("/api/auth/two-factor/enable", "POST", { password: demoPassword })).status).toBe(404)

  const cookie = login.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ")
  const strictSession = await strict.fetch(new Request(`${origin}/api/session`, { headers: { Cookie: cookie } }))
  expect(strictSession.status).toBe(401)
  expect((await browser("/api/auth/sign-out", "POST")).status).toBe(200)
  expect((await browser("/api/session")).status).toBe(401)
})

test("reports are stored encrypted and blocked when a scan fails or is unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "practice-relay-storage-"))
  const store = privateReports(directory, randomBytes(32), reportScanner(undefined, true))
  const fixture = new TextEncoder().encode("Synthetic report text")
  const key = await store.put(fixture)
  expect(await store.get(key)).toEqual(fixture)
  expect((await readFile(join(directory, key))).includes(fixture)).toBe(false)
  await expect(store.put(new TextEncoder().encode("PRACTICERELAY_SYNTHETIC_SCAN_REJECTION"))).rejects.toMatchObject({ code: "file_rejected" })
  await expect(reportScanner()(fixture)).rejects.toMatchObject({ code: "scan_unavailable" })
  await store.remove(key)
  await expect(store.get(key)).rejects.toMatchObject({ code: "not_found" })
})

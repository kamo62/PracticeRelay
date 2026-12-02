import { createHmac } from "node:crypto"
import { expect } from "bun:test"
import type { Pool } from "pg"
import { createApp } from "../server/app"
import { HttpError } from "../server/platform"

export const origin = "http://127.0.0.1:3000"
export const demoPassword = "Synthetic-practice-demo-2026"

export function client(app: ReturnType<typeof createApp>) {
  const cookies = new Map<string, string>()
  return async (path: string, method = "GET", body?: object | FormData | Blob, extras?: HeadersInit) => {
    const headers = new Headers(extras)
    const cookie = Array.from(cookies, ([key, value]) => `${key}=${value}`).join("; ")
    if (cookie) headers.set("Cookie", cookie)
    if (method !== "GET" && !headers.has("Origin")) headers.set("Origin", origin)
    if (body && !(body instanceof FormData) && !(body instanceof Blob)) headers.set("Content-Type", "application/json")
    const response = await app.fetch(new Request(new URL(path, origin), {
      method,
      headers,
      body: body instanceof FormData || body instanceof Blob ? body : body === undefined ? undefined : JSON.stringify(body),
    }))
    for (const entry of response.headers.getSetCookie()) {
      const [pair] = entry.split(";")
      const separator = pair.indexOf("=")
      const key = pair.slice(0, separator)
      const value = pair.slice(separator + 1)
      if (value) cookies.set(key, value)
      else cookies.delete(key)
    }
    return response
  }
}

export function totp(uri: string) {
  const secret = new URL(uri).searchParams.get("secret")!
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
  let bits = 0
  let buffer = 0
  const key: number[] = []
  for (const symbol of secret.replace(/=+$/, "").toUpperCase()) {
    buffer = (buffer << 5) | alphabet.indexOf(symbol)
    bits += 5
    if (bits < 8) continue
    key.push((buffer >>> (bits - 8)) & 255)
    bits -= 8
  }
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const digest = createHmac("sha1", Buffer.from(key)).update(counter).digest()
  return ((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0")
}

export async function enroll(session: ReturnType<typeof client>, email: string, password = demoPassword) {
  const login = await session("/api/auth/sign-in/email", "POST", { email, password })
  expect(login.status).toBe(200)
  expect((await session("/api/session")).status).toBe(403)
  const setup = await session("/api/auth/two-factor/enable", "POST", { password })
  expect(setup.status).toBe(200)
  const { totpURI } = await setup.json() as { totpURI: string }
  const verification = await session("/api/auth/two-factor/verify-totp", "POST", { code: totp(totpURI) })
  expect(verification.status).toBe(200)
  expect((await session("/api/session")).status).toBe(200)
  return totpURI
}

export function memoryReports() {
  const files = new Map<string, Uint8Array>()
  return {
    async put(bytes: Uint8Array) {
      const id = crypto.randomUUID()
      files.set(id, bytes.slice())
      return id
    },
    async get(id: string) {
      const bytes = files.get(id)
      if (!bytes) throw new HttpError(404, "not_found", "The document is unavailable.")
      return bytes.slice()
    },
    async remove(id: string) {
      files.delete(id)
    },
  }
}

export async function namedUser(
  db: Pool,
  app: ReturnType<typeof createApp>,
  practiceId: string,
  email: string,
  name: string,
  roles: string[],
) {
  const { user } = await app.auth.api.signUpEmail({ body: { email, name, password: demoPassword } })
  await db.query(
    "INSERT INTO membership (practice_id, user_id, name, roles) VALUES ($1, $2, $3, $4)",
    [practiceId, user.id, name, roles],
  )
  return user.id
}

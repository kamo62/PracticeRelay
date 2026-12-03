import { resolve } from "node:path"
import { Pool } from "pg"

export function database(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("Set DATABASE_URL to the dedicated synthetic PracticeRelay database.")
  return new Pool({ connectionString: url, max: 20 })
}

export function appConfig() {
  const baseURL = process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:3000"
  const url = new URL(baseURL)
  if (url.hostname !== "127.0.0.1" || url.protocol !== "http:" || url.pathname !== "/") {
    throw new Error("The synthetic app runs on an HTTP loopback address.")
  }
  const secret = process.env.BETTER_AUTH_SECRET
  if (!secret || secret.length < 32) throw new Error("Set BETTER_AUTH_SECRET to at least 32 random characters.")
  const reportKey = Buffer.from(process.env.REPORT_STORAGE_KEY ?? "", "base64")
  if (reportKey.length !== 32) throw new Error("Set REPORT_STORAGE_KEY to 32 random base64-encoded bytes.")

  return {
    baseURL: url.origin,
    port: Number(url.port || 80),
    secret,
    pocSignIn: process.env.POC_PASSWORD_SIGN_IN === "true",
    reportKey,
    reportPath: resolve(process.env.REPORT_STORAGE_PATH ?? ".data/reports"),
    scanner: process.env.REPORT_SCAN_COMMAND,
    demoScanner: process.env.SYNTHETIC_TEST_SCANNER === "true",
  }
}

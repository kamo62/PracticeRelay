import homepage from "../client/index.html"
import { createApp } from "./app"
import { appConfig, database } from "./config"
import { privateReports, reportScanner } from "./report-storage"

const config = appConfig()
const db = database()
await db.query("SELECT 1")
const reports = privateReports(config.reportPath, config.reportKey, reportScanner(config.scanner, config.demoScanner))
const app = createApp(db, { ...config, reports })

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: config.port,
  development: Bun.argv.includes("--dev"),
  maxRequestBodySize: 12 * 1024 * 1024,
  routes: {
    "/": homepage,
    "/health": () => Response.json({ status: "ok" }),
  },
  async fetch(request) {
    const response = await app.fetch(request)
    const headers = new Headers(response.headers)
    headers.set("X-Content-Type-Options", "nosniff")
    headers.set("Referrer-Policy", "no-referrer")
    headers.set("Cache-Control", "no-store")
    return new Response(response.body, { status: response.status, headers })
  },
})
console.log(`PracticeRelay listening on ${server.url.href}`)

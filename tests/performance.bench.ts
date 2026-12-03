import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { createApp } from "../server/app"
import { database } from "../server/config"
import { migrate } from "../scripts/migrate"
import type { Appointment, Chart, Day, Patient } from "../shared/api"
import { client, enroll, memoryReports, namedUser, origin } from "./http-fixture"

const date = "2030-06-12"
const dayRoute = `/api/day?date=${date}`

function sample(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  return { count: sorted.length, p95Ms: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0) }
}

test("authenticated API under 100 synthetic sessions, historical diary data and a write burst", async () => {
  const db = database(process.env.TEST_DATABASE_URL)
  const app = createApp(db, {
    baseURL: origin, secret: randomBytes(32).toString("hex"), reports: memoryReports(),
  })
  try {
    await migrate(db, app.auth)
    const { rows: practices } = await db.query<{ id: string }>(
      "INSERT INTO practice(name) SELECT 'Performance Practice ' || n FROM generate_series(1, 20) n RETURNING id",
    )

    async function prepare({ id }: { id: string }, index: number) {
      const accounts = await Promise.all(["gp1", "gp2", "desk1", "desk2", "desk3"].map(async (label) => {
        const email = `${label}-${index}@perf.test`
        const userId = await namedUser(db, app, id, email, label, label.startsWith("gp") ? ["clinician"] : ["reception", "billing"])
        const call = client(app)
        await enroll(call, email)
        return { userId, call }
      }))
      const [gp1, gp2, desk] = accounts
      const registration = await desk.call("/api/patients", "POST", {
        firstName: "Synthetic", lastName: "Benchmark", birthDate: "1981-04-09",
      })
      expect(registration.ok).toBe(true)
      const patient = await registration.json() as Patient

      await db.query(
        `INSERT INTO appointment (practice_id, patient_id, clinician_id, starts_at, ends_at, updated_by)
         SELECT $1, $2, CASE WHEN n % 2 = 0 THEN $3 ELSE $4 END,
           timestamptz '2025-12-01 09:00:00+02' - n * interval '40 minutes',
           timestamptz '2025-12-01 09:20:00+02' - n * interval '40 minutes', $5
         FROM generate_series(1, 2500) n`, [id, patient.id, gp1.userId, gp2.userId, desk.userId],
      )
      return { accounts, patient }
    }
    const fixtures = []
    for (let index = 0; index < practices.length; index += 2) {
      fixtures.push(...await Promise.all(practices.slice(index, index + 2)
        .map((practice, offset) => prepare(practice, index + offset))))
    }

    const { accounts: [gp1, gp2, desk, observer], patient: chartPatient } = fixtures[0]
    const note = "Synthetic consultation history. ".repeat(20).trim()
    await db.query(`
      WITH historical_visits AS (
        INSERT INTO encounter (practice_id, appointment_id, patient_id, clinician_id, started_at, ended_at)
        SELECT practice_id, id, patient_id, clinician_id, starts_at, ends_at FROM appointment
         WHERE practice_id = $1 AND patient_id = $2 AND clinician_id = $3
         ORDER BY starts_at DESC LIMIT 100
        RETURNING id, started_at
      )
      INSERT INTO clinical_note_revision (practice_id, encounter_id, patient_id, revision, text, status,
        content_sha256, signed_at, signed_by_id, signed_by_name, filing_status, updated_by)
      SELECT $1, id, $2, 1, $4, 'signed', $5, started_at, $3, 'Benchmark clinician', 'confirmed', $3
        FROM historical_visits
    `, [practices[0].id, chartPatient.id, gp1.userId, note, createHash("sha256").update(note).digest("hex")])
    const chartRoute = `/api/patients/${chartPatient.id}/chart`
    const chart = await (await gp1.call(chartRoute)).json() as Chart
    expect(chart.notes).toHaveLength(100)
    const appointments: Appointment[] = []
    for (let index = 0; index < 50; index++) {
      const start = Date.parse(`${date}T09:00:00+02:00`) + Math.floor(index / 2) * 12 * 60_000
      const suffix = String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26))
      const registered = await desk.call("/api/patients", "POST", {
        firstName: `Synthetic ${suffix}`, lastName: "Benchmark", birthDate: "1981-04-09", confirmDistinct: true,
      })
      if (!registered.ok) throw new Error(await registered.text())
      const patient = await registered.json() as Patient
      const booked = await desk.call("/api/appointments", "POST", {
        patientId: patient.id, clinicianId: index % 2 ? gp2.userId : gp1.userId,
        startsAt: new Date(start).toISOString(), endsAt: new Date(start + 10 * 60_000).toISOString(),
      })
      if (!booked.ok) throw new Error(await booked.text())
      appointments.push(await booked.json() as Appointment)
    }
    const day = await (await desk.call(dayRoute)).json() as Day
    expect(day.appointments).toHaveLength(50)
    await db.query("ANALYZE appointment")

    // Split the emulated 100 ms RTT around the real authenticated app request.
    const networkCall = async (call: typeof desk.call, ...args: Parameters<typeof desk.call>) => {
      const uploadBytes = args[2] ? new TextEncoder().encode(JSON.stringify(args[2])).byteLength : 0
      await Bun.sleep(50 + (uploadBytes * 8 / 5_000))
      const response = await call(...args)
      const bytes = await response.arrayBuffer()
      await Bun.sleep(50 + (bytes.byteLength * 8 / 20_000))
      return { response, bytes }
    }

    const fetches: number[] = []
    const core: number[] = []
    const chartReads: number[] = []
    const starts: number[] = []
    const chargeApprovals: number[] = []
    let errors = 0
    const observed = new Map<string, number>()
    const confirmed = new Map<string, number>()
    const sessions = fixtures.flatMap(({ accounts }) => accounts)
    const arrivals = appointments.map(() => Promise.withResolvers<void>())
    const measured = async (durations: number[], call: typeof desk.call, ...args: Parameters<typeof desk.call>) => {
      const before = performance.now()
      const result = await networkCall(call, ...args)
      durations.push(performance.now() - before)
      if (!result.response.ok) errors++
      return result
    }
    const loadStarted = performance.now()
    await Promise.all([
      ...sessions.map(async ({ call }, index) => {
        let etag: string | null = null
        await Bun.sleep(index * 30)
        for (let cycle = 0; cycle < 5; cycle++) {
          const before = performance.now()
          const { response, bytes } = await networkCall(call, dayRoute, "GET", undefined, etag ? { "If-None-Match": etag } : undefined)
          fetches.push(performance.now() - before)
          if (response.status === 200) {
            etag = response.headers.get("etag")
            if (call === observer.call) {
              const snapshot = JSON.parse(new TextDecoder().decode(bytes)) as Day
              for (const { id, arrivedAt } of snapshot.appointments) {
                if (arrivedAt && !observed.has(id)) observed.set(id, performance.now())
              }
            }
          } else if (response.status !== 304) errors++
          if (cycle < 4) await Bun.sleep(Math.max(0, 3000 - (performance.now() - before)))
        }
      }),
      (async () => {
        for (let index = 0; index < appointments.length; index++) {
          const before = performance.now()
          const { id } = appointments[index]
          const { response } = await networkCall(desk.call, `/api/appointments/${id}/check-in`, "POST", { identityConfirmed: true })
          if (response.ok) confirmed.set(id, performance.now())
          else errors++
          arrivals[index].resolve()
          core.push(performance.now() - before)
          await Bun.sleep(Math.max(0, 200 - (performance.now() - before)))
        }
      })(),
      ...[gp1, gp2].map(async ({ call }, clinicianIndex) => {
        for (let index = clinicianIndex; index < 20; index += 2) {
          await arrivals[index].promise
          const path = `/api/appointments/${appointments[index].id}`
          const visit = await measured(starts, call, `${path}/start`, "POST", {})
          if (!visit.response.ok) continue
          const { encounterId } = JSON.parse(new TextDecoder().decode(visit.bytes)) as Appointment
          await measured(chargeApprovals, call, `/api/encounters/${encounterId}/charge`, "PUT", {
            revision: null, lines: [{ description: "Synthetic consultation", amountCents: 60_000 }],
          })
          if (!(await networkCall(call, `${path}/end`, "POST", {})).response.ok) errors++
        }
      }),
      (async () => {
        for (let index = 0; index < 20; index++) {
          await measured(chartReads, gp1.call, chartRoute)
          await Bun.sleep(400)
        }
      })(),
    ])

    const queueFreshness = Array.from(confirmed, ([id, at]) => Math.max(0, observed.get(id)! - at))
    console.log(JSON.stringify({
      fixture: { practices: 20, namedSessions: sessions.length, historicalAppointments: 50_000, demoAppointments: 50, chartRecords: 100 },
      network: { emulatedRoundTripMs: 100, downloadMbps: 20, uploadMbps: 5 }, durationMs: Math.round(performance.now() - loadStarted),
      errors, dayApi: sample(fetches), chartApi: sample(chartReads), checkInApi: sample(core),
      startVisitApi: sample(starts), approveChargeApi: sample(chargeApprovals), observedQueueRefresh: sample(queueFreshness),
    }, null, 2))
    expect(errors).toBe(0)
    expect(observed.size).toBe(appointments.length)
    expect(sample(fetches).p95Ms).toBeLessThanOrEqual(2500)
    expect(sample(chartReads).p95Ms).toBeLessThanOrEqual(2500)
    expect(sample(core).p95Ms).toBeLessThanOrEqual(500)
    expect(sample(starts).p95Ms).toBeLessThanOrEqual(500)
    expect(sample(chargeApprovals).p95Ms).toBeLessThanOrEqual(500)
    expect(sample(queueFreshness).p95Ms).toBeLessThanOrEqual(5000)
  } finally {
    await db.end()
  }
}, 120_000)

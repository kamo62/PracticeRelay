import { createAuth } from "../server/auth"
import { appConfig, database } from "../server/config"
import { transaction } from "../server/platform"
import { privateReports, reportScanner } from "../server/report-storage"
import { seedWorkflow } from "./seed-workflow"
import type { Profession, Role } from "../shared/api"

const demoPassword = "Synthetic-practice-demo-2026"
const practiceId = "b708d1bd-933f-4753-b793-f4732d5def19"
const otherId = "f1af60b7-d394-4aec-af7f-ef75d76fb71b"

const users = {
  reception: { email: "receptionist@receptionist.com", password: "receptionist", name: "Lerato Molefe", roles: ["reception", "billing", "intake", "sender"] },
  gp: { email: "doctor@doctor.com", password: "doctor", name: "Dr Amani Naidoo", roles: ["clinician"], profession: "doctor" },
  dentist: { email: "dentist@dentist.com", password: "dentist", name: "Dr Zee Maseko", roles: ["clinician"], profession: "dentist" },
  finance: { email: "admin@admin.com", password: "admin", name: "Karabo Sithole", roles: ["finance", "billing", "manager"] },
  cover: { email: "cover@practice-relay.test", name: "Dr Ayanda Nkosi", roles: ["clinician"] },
  manager: { email: "manager@practice-relay.test", name: "Mpho Radebe", roles: ["manager"] },
  other: { email: "other@practice-relay.test", name: "Dr Nandi Dlamini", roles: ["clinician"] },
} satisfies Record<string, { email: string; password?: string; name: string; roles: Role[]; profession?: Profession }>

const { baseURL, secret, reportPath, reportKey, scanner, demoScanner } = appConfig()
const db = database()
const auth = createAuth(db, baseURL, secret, true)
try {
  await db.query("INSERT INTO practice (id, name) VALUES ($1, $2), ($3, $4) ON CONFLICT DO NOTHING",
    [practiceId, "Jacaranda Family Practice", otherId, "Other Synthetic Practice"])
  const { internalAdapter, password: passwords } = await auth.$context
  for (const [address, user] of Object.entries(users)) {
    const { email, name, roles } = user
    const password = "password" in user ? user.password : demoPassword
    const profession = "profession" in user ? user.profession : null
    let account = await internalAdapter.findUserByEmail(email)
    if (!account && "password" in user) {
      const hash = await passwords.hash(password)
      await transaction(db, async (tx) => {
        const { rows: [legacy] } = await tx.query<{ id: string }>(
          `UPDATE "user" u SET email = $1, "twoFactorEnabled" = false, "updatedAt" = now()
           FROM membership m WHERE u.id = m.user_id AND u.email = $2 AND m.practice_id = $3
           RETURNING u.id`, [email, `${address}@practice-relay.test`, practiceId],
        )
        if (!legacy) return
        const credential = await tx.query(
          `UPDATE account SET password = $1, "updatedAt" = now()
           WHERE "userId" = $2 AND "providerId" = 'credential' AND "accountId" = $2`, [hash, legacy.id],
        )
        if (credential.rowCount !== 1) throw new Error(`Missing seeded credential for ${address}.`)
        await tx.query('DELETE FROM "twoFactor" WHERE "userId" = $1', [legacy.id])
        await tx.query('DELETE FROM "session" WHERE "userId" = $1', [legacy.id])
      })
      account = await internalAdapter.findUserByEmail(email)
    }
    const { user: { id } } = account ?? await auth.api.signUpEmail({ body: { email, name, password } })
    await db.query(
      `INSERT INTO membership (practice_id, user_id, name, roles, profession) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (practice_id, user_id) DO NOTHING`,
      [address === "other" ? otherId : practiceId, id, name, roles, profession],
    )
  }
  await seedWorkflow(db, privateReports(reportPath, reportKey, reportScanner(scanner, demoScanner)), practiceId, {
    doctor: users.gp.email,
    dentist: users.dentist.email,
    cover: users.cover.email,
    desk: users.reception.email,
    manager: users.manager.email,
  })
  console.log("Synthetic practice, staff, diary and clinical fixtures ready. See README.md for the rehearsal.")
} finally {
  await db.end()
}

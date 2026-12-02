import { createAuth } from "../server/auth"
import { appConfig, database } from "../server/config"
import { privateReports, reportScanner } from "../server/report-storage"
import { seedWorkflow } from "./seed-workflow"
import type { Profession, Role } from "../shared/api"

const demoPassword = "Synthetic-practice-demo-2026"
const practiceId = "b708d1bd-933f-4753-b793-f4732d5def19"
const otherId = "f1af60b7-d394-4aec-af7f-ef75d76fb71b"

const users: { address: string; name: string; roles: Role[]; profession?: Profession }[] = [
  { address: "reception", name: "Lerato Molefe", roles: ["reception", "billing", "intake", "sender"] },
  { address: "gp", name: "Dr Amani Naidoo", roles: ["clinician"], profession: "doctor" },
  { address: "dentist", name: "Dr Zee Maseko", roles: ["clinician"], profession: "dentist" },
  { address: "finance", name: "Karabo Sithole", roles: ["finance", "billing", "manager"] },
  { address: "cover", name: "Dr Ayanda Nkosi", roles: ["clinician"] },
  { address: "manager", name: "Mpho Radebe", roles: ["manager"] },
  { address: "other", name: "Dr Nandi Dlamini", roles: ["clinician"] },
]

const { baseURL, secret, reportPath, reportKey, scanner, demoScanner } = appConfig()
const db = database()
const auth = createAuth(db, baseURL, secret)
try {
  await db.query("INSERT INTO practice (id, name) VALUES ($1, $2), ($3, $4) ON CONFLICT DO NOTHING",
    [practiceId, "Jacaranda Family Practice", otherId, "Other Synthetic Practice"])
  const { internalAdapter } = await auth.$context
  for (const user of users) {
    const email = `${user.address}@practice-relay.test`
    const account = (await internalAdapter.findUserByEmail(email)) ??
      (await auth.api.signUpEmail({ body: { email, name: user.name, password: demoPassword } }))
    await db.query(
      `INSERT INTO membership (practice_id, user_id, name, roles, profession) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (practice_id, user_id) DO NOTHING`,
      [user.address === "other" ? otherId : practiceId, account.user.id, user.name, user.roles, user.profession ?? null],
    )
  }
  await seedWorkflow(db, privateReports(reportPath, reportKey, reportScanner(scanner, demoScanner)), practiceId)
  console.log("Synthetic practice, staff, diary and clinical fixtures ready. See README.md for the rehearsal.")
} finally {
  await db.end()
}

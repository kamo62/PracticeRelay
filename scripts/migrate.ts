import { readdir } from "node:fs/promises"
import { getMigrations } from "better-auth/db/migration"
import type { Pool } from "pg"
import { createAuth } from "../server/auth"
import { appConfig, database } from "../server/config"
import { transaction } from "../server/platform"

export async function migrate(db: Pool, auth: ReturnType<typeof createAuth>) {
  const authMigration = await getMigrations(auth.options)
  await authMigration.runMigrations()

  const migrationDir = new URL("../db/migrations/", import.meta.url)
  const files = (await readdir(migrationDir)).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort()
  await transaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(530421001)")
    await tx.query("CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY)")
    for (const name of files) {
      if ((await tx.query("SELECT 1 FROM schema_migration WHERE name = $1", [name])).rowCount) continue
      await tx.query(await Bun.file(new URL(name, migrationDir)).text())
      await tx.query("INSERT INTO schema_migration VALUES ($1)", [name])
    }
  })
}

if (import.meta.main) {
  const { baseURL, secret } = appConfig()
  const db = database()
  try {
    await migrate(db, createAuth(db, baseURL, secret))
    console.log("Database migrations applied.")
  } finally {
    await db.end()
  }
}

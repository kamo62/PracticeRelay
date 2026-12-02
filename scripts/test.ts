import { Pool } from "pg"

const source = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
if (!source) throw new Error("Set DATABASE_URL or TEST_DATABASE_URL to the dedicated local PostgreSQL instance.")
const testUrl = new URL(source)
if (!["localhost", "127.0.0.1"].includes(testUrl.hostname)) {
  throw new Error("The synthetic test runner creates a new database on a loopback PostgreSQL instance.")
}

const name = `practice_relay_test_${crypto.randomUUID().replaceAll("-", "")}`
const control = new Pool({ connectionString: source, max: 1 })
let created = false
try {
  await control.query(`CREATE DATABASE "${name}"`)
  created = true
  testUrl.pathname = `/${name}`
  const command = Bun.spawn(["bun", "test", ...process.argv.slice(2)], {
    env: { ...process.env, TEST_DATABASE_URL: testUrl.href },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  process.exitCode = await command.exited
} finally {
  if (created) {
    const { rows: [target] } = await control.query("SELECT datname FROM pg_database WHERE datname = $1", [name])
    if (target?.datname === name) {
      console.log(`Removing temporary test database ${name}`)
      await control.query(`DROP DATABASE "${name}" WITH (FORCE)`)
    }
  }
  await control.end()
}

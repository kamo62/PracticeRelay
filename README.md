# PracticeRelay

Synthetic workflow application for a South African GP practice. The [product plan](practice-workspace-plan.md) defines MVP1 scope and acceptance. The [API contract](shared/api-contract.md) defines the browser and server boundary.

## Run locally

Install Bun 1.3.10 or later and use a dedicated PostgreSQL database. The following example starts PostgreSQL 16 in Docker with loopback-only test access. Run it once, then use `docker start practice-relay-local-postgres` when restarting.

```sh
docker run --name practice-relay-local-postgres \
  -e POSTGRES_USER=practice_relay -e POSTGRES_DB=practice_relay \
  -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:55441:5432 \
  -v practice-relay-local-postgres:/var/lib/postgresql/data -d postgres:16
bun install
cp .env.example .env
```

Fill `BETTER_AUTH_SECRET` and `REPORT_STORAGE_KEY` with two separate values from `openssl rand -base64 32`. Keep the report storage key when moving or restoring the encrypted files.

```sh
bun run db:migrate
bun run db:seed
bun run dev
```

Open http://127.0.0.1:3000. The seed creates `reception@practice-relay.test`, `gp@practice-relay.test`, `cover@practice-relay.test`, `manager@practice-relay.test` and `other@practice-relay.test` with the public fixture password `Synthetic-practice-demo-2026`. Enrol each role in an authenticator the first time it signs in. Use separate browser profiles or a normal and private window for the receptionist and doctor. The other practice identity is for isolation checks.

The default example enables the deterministic synthetic scan check. To use an installed ClamAV scanner, set `REPORT_SCAN_COMMAND` to the `clamscan` executable and remove `SYNTHETIC_TEST_SCANNER`. Uploads fail closed if scanning is unavailable. The web server binds to loopback and the practice invitations use synthetic `.test` addresses.

## Verification

```sh
bun run check
bun run build
bun run test
```

The test command creates an isolated disposable database on the configured local PostgreSQL instance. The connection needs permission to create a database. The [acceptance scenarios](practice-workspace-plan.md#13-performance-and-workflow-verification) include a two-role morning, a corrected report and a mock scheme response. Real patient records and external submissions belong to a separately approved pilot.

# PracticeRelay

Synthetic workflow application for a South African GP practice. The [product plan](practice-workspace-plan.md) defines MVP1 scope and acceptance. The [API contract](shared/api-contract.md) defines the browser and server boundary.

## Run locally

PracticeRelay runs directly on your machine with Bun 1.3.10 or later and a dedicated PostgreSQL database. On macOS, install and run PostgreSQL 16 with Homebrew. `brew services run` starts it for the current session without registering it to launch at login.

```sh
brew install postgresql@16
brew services run postgresql@16
"$(brew --prefix postgresql@16)/bin/createdb" -h 127.0.0.1 -p 5432 practice_relay
bun install
cp -n .env.example .env
```

For native PostgreSQL, set `DATABASE_URL` in `.env` to `postgresql://YOUR_MAC_USERNAME@127.0.0.1:5432/practice_relay`, using the username shown by `id -un`. On a fresh setup, fill `BETTER_AUTH_SECRET` and `REPORT_STORAGE_KEY` with two separate values from `openssl rand -base64 32`. Keep the report storage key when moving or restoring the encrypted files.

```sh
bun run db:migrate
bun run db:seed
bun run start
```

If you already have the `practice-relay-local-postgres` Docker container and want to use its database, start it with `docker start practice-relay-local-postgres` and use the port 55441 connection in `.env.example`. To keep those demo records when switching to native PostgreSQL, dump and restore the database first.

### Sign in to the local demo

Open [PracticeRelay](http://127.0.0.1:3000/) and sign in with the account for the workspace you want.

| Workspace | Demo email | Demo password |
| --- | --- | --- |
| Reception | `receptionist@receptionist.com` | `receptionist` |
| Doctor | `doctor@doctor.com` | `doctor` |
| Dentist | `dentist@dentist.com` | `dentist` |
| Finance admin | `admin@admin.com` | `admin` |

The example `.env` sets `POC_PASSWORD_SIGN_IN=true` for the local synthetic demo. For an existing installation, add that setting, run `bun run db:seed` to update the demo accounts in place, and restart the server. Sign out to switch roles, or use separate browser profiles to keep several roles open. The separate MFA rehearsal runs with the setting unset.

The fixture also provides `cover@practice-relay.test` for a covering doctor, `manager@practice-relay.test` for team administration and `other@practice-relay.test` for checking practice isolation. Those three use `Synthetic-practice-demo-2026`.

The default example enables the deterministic synthetic scan check. To use an installed ClamAV scanner, set `REPORT_SCAN_COMMAND` to the `clamscan` executable and remove `SYNTHETIC_TEST_SCANNER`. Uploads fail closed if scanning is unavailable. The web server binds to loopback and the practice invitations use synthetic `.test` addresses.

## Rehearse the morning

1. In reception, open today's diary and check in a patient. Try an overlapping booking and a separate walk-in. The doctor should see the arrival on refresh.
2. In the doctor view, begin the visit and verify the name and date of birth. Save a manual note and approve a charge slip. End the visit while the note is still a draft.
3. In checkout, download the approved slip, mark it exported and record a mock acceptance with a reference such as `MOCK-INV-007`. Try an uncertain acknowledgement before recording it. Close the operational visit.
4. In the doctor view, sign the note, confirm filing and export the signed PDF. Amend it and verify that the earlier revision is still available. In results, acknowledge the assigned report, upload a correction through intake and verify that it comes back for review.
5. In the scheme queue, verify a synthetic request and prepare a response with one selected report. The clinician records the disclosure authority before approving the exact package. Record the mock send and reconcile the acknowledgement. Use the second practice account to check that saved chart or report URLs remain inaccessible.
6. In reception, check in the dentist's patient from the shared diary. In the Dental room, verify identity and use the dental note template to record the tooth or site, findings and plan. End the visit and send its approved charge to the mock biller through Checkout.
7. In Finance, open the accepted account, record part of the amount as a payment and download its acknowledgement. The balance and net collections should reflect the payment. Record a second payment, or accept an invoice correction that creates a credit and record a refund. Use a reasoned reversal to correct an entry.

The Finance workspace tracks balances and records collections against invoices accepted by the mock biller. It records payments, refunds and reversals made through another channel.

## Rehearse a consultation

1. Sign in as the doctor and choose Amahle Dube in today's agenda. Read the most recent signed note in the patient file beside the visit. The current-time marker and delay badges update with the diary. The delay badge uses the longest wait past a booked start or overrun past the current consult's end.
2. Check in the patient through reception. In the Consulting room, start the visit and confirm the patient's stated name and date of birth. Record the reason, history, observations, assessment, plan and any review date. In the Dental room, use the tooth chart to select permanent or primary teeth and attach findings to teeth, surfaces or other oral sites.
3. For recording, use synthetic audio. Confirm the patient's agreement in the demo and click **Confirm consent and start**. Allow microphone access in the browser. Pause or resume as needed, then click **Stop recording** and **Save recording**. Open the same visit to load playback. The assigned clinician can withdraw consent to disable playback and remove the saved audio.
4. Save the clinical draft, review it and sign. Open the patient's prior notes to see the signed revision on subsequent visits. Any amendment needs a reason and preserves the signed original.

The local demo saves one encrypted recording per consent grant, up to 30 minutes or 10 MB. Unsaved audio stays in the open browser tab until it is saved or discarded. Playback is available from its encounter. Transcription, AI-generated notes, prescribing and real-patient recording remain outside this demo.

## Verification

```sh
bun run check
bun run build
bun run test
bun run test ./tests/performance.bench.ts
```

The test command creates an isolated disposable database on the configured local PostgreSQL instance. The connection needs permission to create a database. Install `pg_dump` and `psql` for the restore rehearsal. The [acceptance scenarios](practice-workspace-plan.md#13-performance-and-workflow-verification) include a two-role morning, a corrected report and a mock scheme response. Real patient records and external submissions belong to a separately approved pilot.

The [synthetic reconciliation fixtures](tests/fixtures/reconciliation/README.md) include booking, banking and mock medical-aid examples with expected ledger outcomes.

For a synthetic backup, pause the app before dumping PostgreSQL and copying the encrypted report directory. Keep the report key and authentication secret separately. Restore to an empty dedicated database and a separate report directory, then sign in and verify a signed amendment and original report before relying on the copy. The patient-level chart export is a JSON download with signed history, verified originals encoded in base64, and a manifest with provenance and file hashes.

## Licence

PracticeRelay is licensed under the [MIT Licence](LICENSE).

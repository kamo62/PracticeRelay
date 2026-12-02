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

### Sign in to the local demo

Open [PracticeRelay](http://127.0.0.1:3000/) and use the email for the workspace you want. The shared demo password is `Synthetic-practice-demo-2026`.

| Workspace | Demo email |
| --- | --- |
| Reception | `reception@practice-relay.test` |
| Doctor | `gp@practice-relay.test` |
| Dentist | `dentist@practice-relay.test` |
| Finance admin | `finance@practice-relay.test` |

On the first sign-in for each account, confirm your password and choose **Create setup key**. Add the key to your authenticator app as a time-based entry, save the backup codes, and enter the six-digit code to **Finish setup**. For later sign-ins, enter the currently displayed code from that account in your authenticator. Sign out to switch roles, or use separate browser profiles to keep several roles open.

The fixture also provides `cover@practice-relay.test` for a covering doctor, `manager@practice-relay.test` for team administration and `other@practice-relay.test` for checking practice isolation.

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

For a synthetic backup, pause the app before dumping PostgreSQL and copying the encrypted report directory. Keep the report key and authentication secret separately. Restore to an empty dedicated database and a separate report directory, then sign in and verify a signed amendment and original report before relying on the copy. The patient-level chart export is a JSON download with signed history, verified originals encoded in base64, and a manifest with provenance and file hashes.

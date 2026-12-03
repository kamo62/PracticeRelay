# PracticeRelay month-end rehearsal

Run one synthetic practice day from the first booking through month-end finance close. All identifiers, people, rooms and financial records are made up. Dates use Johannesburg time unless a timestamp explicitly ends in `Z`. Amounts in the input and expected output are integer cents.

## Inputs

- [Bookings](bookings.json) has the clinicians, shared resources and 48 reception or consultation actions, including four visits that continue through medical aid. Apply the listed actions in order. Treat slot end times as exclusive. A patient, clinician or room can only be booked in one overlapping slot.
- [Billing events](billing-events.jsonl) has 23 deliveries. Replay in file order. The `at` timestamp is the source event time. An already known event ID with identical contents is the same delivery. An old acknowledgement can never replace a newer accepted revision.
- [Remittance](remittance.csv) explains the two batch deposits. Use biller references and line IDs when tracing an allocation.
- [Bank statement](bank.csv) has seven lines for six transactions. It starts with a refund and repeats a settlement. Import in file order and use each transaction's timestamp for the reporting day.
- [Expected result](expected.json) records the booking decisions, completed visits, invoice revisions, precise allocations, exceptions and daily totals.

## Where it gets messy

| Booking or finance event | Expected decision |
|---|---|
| BOOK-02 and BOOK-03 | Reject a clinician's overlapping booking and a second booking for the same patient with a different clinician. Keep B-101. |
| BOOK-05 and BOOK-10 | Reject two dentists using the same chair and a booking starting outside the clinician's availability. |
| BOOK-11 through BOOK-13 | Move B-106 and reject the stale cancellation. Cancel B-109 before attendance. |
| BOOK-20 through BOOK-26 | Keep one arrival despite the retry. Release the no-show slot and check in one walk-in despite duplicate submission. A late arrival to the original appointment requires a new booking. |
| BILL-003, BILL-004 and BILL-018 | The export's acknowledgement appears lost. Hold the resend, accept the late acknowledgement, and ignore the identical redelivery. |
| BILL-014 and BILL-022 | Review an acknowledgement for a cancelled visit with no encounter. Preserve revision 2 when an acknowledgement for revision 1 arrives again. |
| BANK-001 through BANK-006 | Split and deduplicate a grouped deposit, retain an unmatched R500 payment, and hold a R440 deposit against a R450 remittance while the invoice remains unconfirmed. Defer the R100 refund until the correction and original payment are known. Apply only the R200 disputed portion of the original R700 allocation. |
| Johannesburg month-end | A payment at 21:59 UTC is still November. A refund at 22:02 UTC falls in December, even though both bank timestamps have the same UTC date. |

After all inputs arrive, the R2,140 net bank activity comprises R1,200 net allocated and R940 unallocated. Outstanding invoices total R1,200, with R50 in credit on a separate account. The pending R450 charge has no accepted invoice.

## Replay checks

Replay the whole fixture twice, with the bank stream first on the second run. Stop between receiving a source record and applying its ledger entries, then restart. Stop again after ledger entries commit but before returning success. Compare both recovered outputs with the expected result. Every deposit, allocation and booking decision should appear once. The incomplete inputs should stay visible for review.

The current app already has protections for clinician overlaps, stale edits, walk-in retries and uncertain handovers. The month-end result describes the intended replay and reconciliation workflow. The actual Finance API currently takes individual entries on a known account.

## Verified on the current app

A disposable PostgreSQL probe used the fixture's booking requests and checked the existing API:

- BOOK-02 returned 409 for the clinician overlap.
- BOOK-03 returned 200 for the patient overlap. That booking then caused the intended dental appointment in BOOK-04 to return 409.
- BOOK-05 returned 400 with a room field. After cancelling BOOK-03 and booking BOOK-04, the API accepted both dentists' bookings when the room field was omitted.
- BOOK-10 returned 200 even after the clinician's availability override was saved.

The expected ledger's invoice balances, bank allocations and reporting cut-offs have been checked against the input data. They are acceptance targets for the new reconciliation workflow.

## Medical-aid follow-on

[Medical-aid shortfalls and write-offs](../medical-aid/README.md) joins four visits to their claim events and covers split payer responsibility, unapplied receipts, claim reprocessing and a reversed write-off.

# Medical-aid shortfalls and write-offs

Four completed visits from the [synthetic practice day](../README.md) continue into claim settlement. [Claim events](claim-events.json) contain the amounts in cents and the order the app learns about them. [Expected ledger](expected-ledger.json) includes the balances to show the patient, biller and practice manager. The split in each case is supplied as evidence for the test.

| Claim | What happened | Expected result |
| --- | --- | --- |
| CLM-201 | Procedure R1,500. Medical aid pays R990 (66%). The remittance and verified agreement identify R210 as a contractual reduction and R300 as patient responsibility. The patient pays R100. | A R50 approved waiver leaves R150 due. An earlier R80 write-off is reversed in full before the R50 is posted. A further R160 write-off is rejected. |
| CLM-202 | Procedure R1,000. Medical aid pays R660 (66%). Billing verifies that the full R340 difference is collectible. The patient paid R200 in advance. | Apply the prepayment and show R140 outstanding. |
| CLM-203 | Procedure R1,200. Medical aid initially pays R792. Billing flags the R408 for review. A second EFT arrives ahead of the revised remittance. | The R408 stays off the patient statement throughout. The revised remittance lets billing apply the second EFT and close the claim. Replaying the old notice and EFT changes nothing. |
| CLM-204 | Procedure R800. The scheme requests missing documentation and pays R0. | Keep R800 in the claim follow-up queue. The patient's collectible balance is R0. |

Keep the original charge, payer decisions, cash movements and approved adjustments visible in the history. Show contractual reductions and discretionary write-offs separately from receipts and refunds. A write-off affects the balance and has no cash movement. Record its amount, reason, approving user and link to the original entry when reversing it.

The final R4,500 in original charges accounts for R2,850 in scheme receipts, R300 in patient receipts, R210 in contractual adjustment, R50 in net write-offs, R290 in patient balances and R800 in claim review. Kill the import after recording the approval but before applying its write-off, then rerun it. The R50 waiver should affect the ledger once and the cash receipts should still total R3,150.

Current PracticeRelay Finance stores one balance per account and supports payments, refunds and reversals. The fixtures describe the proposed split balances, adjudication replay and approved non-cash adjustments.

The current Finance API returned HTTP 400 `invalid_input` for the fixture's R50 write-off in a disposable database. The input was rejected before account lookup. The expected balances and intermediate states were checked separately by replaying the synthetic inputs.

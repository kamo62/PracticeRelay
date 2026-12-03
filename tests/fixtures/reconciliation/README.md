# PracticeRelay synthetic practice day

Start with [practice-day.json](practice-day.json). It links a single Johannesburg diary on 30 November to checkout, bank settlement and four medical-aid claims. Follow the money through 18 December. Every patient, clinician, room and payment reference is made up.

## What to replay

1. [Reception and consultations](month-end/bookings.json). A double-booked patient, a shared dental chair, a booking outside availability, a stale cancellation, a no-show and a retried walk-in. Four afternoon visits become medical-aid claims. The other completed visits follow the checkout flow.
2. [Checkout, remittances and bank](month-end/README.md). A lost acknowledgement, a reply for a cancelled visit, a stale invoice revision, a duplicated split settlement, a short deposit, an ambiguous payment, a refund, a partial chargeback and the Johannesburg reporting cut-off.
3. [Medical aid and patient balances](medical-aid/README.md). A 66% scheme payment with different reasons for the remaining balance, an unapplied deposit, a possible PMB shortfall, missing documentation, and a reversed and corrected write-off.

The claim records join to the completed visit using `booking`. The bank statement and the medical-aid receipt events represent distinct movements in this fixture. Each file keeps its own expected ledger.

## Expected close

The [combined expected result](expected-practice-day.json) covers nine completed visits. The latest accepted checkout invoices and submitted claim lines total R6,850, with a separate R450 checkout charge still pending. Of R5,290 in net cash movements, R4,350 has been applied and R940 is unallocated. The close shows R1,490 outstanding, R50 of credit, R800 in claim review, a R210 contractual adjustment and R50 written off.

Compare the same result after replaying duplicate deliveries, feeding the bank file before the remittance, and interrupting before and after ledger posting. The write-off should affect the balance once and leave cash collections unchanged.

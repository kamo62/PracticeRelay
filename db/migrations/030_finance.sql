CREATE TABLE finance_entry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('payment', 'refund', 'reversal')),
  method text NOT NULL CHECK (method IN ('cash', 'card', 'eft', 'biller')),
  net_cents bigint NOT NULL CHECK (net_cents BETWEEN -9007199254740991 AND 9007199254740991 AND net_cents <> 0),
  reference text,
  reason text,
  reverses_entry_id uuid,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (practice_id, request_id),
  UNIQUE (practice_id, encounter_id, id),
  UNIQUE (practice_id, encounter_id, reverses_entry_id),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES charge_account (practice_id, encounter_id),
  FOREIGN KEY (practice_id, recorded_by) REFERENCES membership (practice_id, user_id),
  FOREIGN KEY (practice_id, encounter_id, reverses_entry_id) REFERENCES finance_entry (practice_id, encounter_id, id),
  CHECK ((kind = 'reversal') = (reverses_entry_id IS NOT NULL)),
  CHECK (kind <> 'payment' OR net_cents > 0),
  CHECK (kind <> 'refund' OR net_cents < 0),
  CHECK (kind = 'payment' OR NULLIF(btrim(reason), '') IS NOT NULL)
);

CREATE INDEX finance_entry_day ON finance_entry (practice_id, recorded_at);

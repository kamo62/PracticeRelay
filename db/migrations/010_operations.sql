-- The extension is shared by all practice and test schemas in this database.
SELECT pg_advisory_xact_lock(hashtextextended('practice-relay:extension:btree_gist', 0));
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

CREATE TABLE patient (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL REFERENCES practice(id),
  first_name text NOT NULL,
  last_name text NOT NULL,
  birth_date date NOT NULL,
  UNIQUE (practice_id, id)
);

CREATE INDEX patient_name_birth_idx
  ON patient (practice_id, lower(first_name), lower(last_name), birth_date);

CREATE TABLE clinician_availability (
  practice_id uuid NOT NULL,
  clinician_id text NOT NULL,
  day date NOT NULL,
  begins_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  PRIMARY KEY (practice_id, clinician_id, day),
  FOREIGN KEY (practice_id, clinician_id) REFERENCES membership(practice_id, user_id),
  CHECK (begins_at < ends_at)
);

CREATE TABLE appointment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  clinician_id text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'booked',
  arrived_at timestamptz,
  arrived_by text,
  walk_in_request_id text,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by text NOT NULL,
  UNIQUE (practice_id, id),
  UNIQUE (practice_id, id, patient_id, clinician_id),
  UNIQUE (practice_id, walk_in_request_id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, clinician_id) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, arrived_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, updated_by) REFERENCES membership(practice_id, user_id),
  CHECK (starts_at < ends_at),
  CHECK (status IN ('booked', 'arrived', 'in_consultation', 'ready_for_checkout', 'closed', 'cancelled', 'no_show')),
  CHECK ((arrived_at IS NULL) = (arrived_by IS NULL)),
  CHECK ((status IN ('arrived', 'in_consultation', 'ready_for_checkout', 'closed')) = (arrived_at IS NOT NULL)),
  CHECK (walk_in_request_id IS NULL OR arrived_at IS NOT NULL),
  CONSTRAINT appointment_no_overlap EXCLUDE USING gist (
    practice_id WITH =,
    clinician_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
  ) WHERE (status NOT IN ('cancelled', 'no_show'))
);

CREATE INDEX appointment_day_idx
  ON appointment USING gist (practice_id, clinician_id, tstzrange(starts_at, ends_at, '[)'));
CREATE INDEX appointment_checkout_idx
  ON appointment (practice_id, status, starts_at) WHERE status IN ('ready_for_checkout', 'closed');
CREATE INDEX appointment_patient_clinician_idx ON appointment (practice_id, patient_id, clinician_id);

CREATE TABLE encounter (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  clinician_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  UNIQUE (practice_id, id),
  UNIQUE (practice_id, appointment_id),
  FOREIGN KEY (practice_id, appointment_id, patient_id, clinician_id)
    REFERENCES appointment(practice_id, id, patient_id, clinician_id),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE INDEX encounter_patient_clinician_idx ON encounter (practice_id, patient_id, clinician_id);

CREATE TABLE appointment_revision (
  practice_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  clinician_id text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL,
  PRIMARY KEY (practice_id, appointment_id, revision),
  FOREIGN KEY (practice_id, appointment_id) REFERENCES appointment(practice_id, id),
  FOREIGN KEY (practice_id, clinician_id) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, updated_by) REFERENCES membership(practice_id, user_id)
);

CREATE TABLE charge_account (
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  invoice_reference text,
  PRIMARY KEY (practice_id, encounter_id),
  UNIQUE (practice_id, invoice_reference),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES encounter(practice_id, id)
);

CREATE TABLE charge_revision (
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  supersedes_revision integer,
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) > 0),
  reason text,
  prior_invoice_reference text,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by text NOT NULL,
  PRIMARY KEY (practice_id, encounter_id, revision),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES charge_account(practice_id, encounter_id),
  FOREIGN KEY (practice_id, encounter_id, supersedes_revision)
    REFERENCES charge_revision(practice_id, encounter_id, revision),
  FOREIGN KEY (practice_id, approved_by) REFERENCES membership(practice_id, user_id),
  CHECK (
    (revision = 1 AND supersedes_revision IS NULL)
    OR (revision > 1 AND supersedes_revision IS NOT NULL AND supersedes_revision = revision - 1
      AND reason IS NOT NULL AND length(btrim(reason)) > 0)
  )
);

CREATE TABLE charge_handover_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  revision integer NOT NULL,
  status text NOT NULL CHECK (status IN ('exported', 'accepted', 'failed', 'uncertain')),
  invoice_reference text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by text NOT NULL,
  FOREIGN KEY (practice_id, encounter_id, revision) REFERENCES charge_revision(practice_id, encounter_id, revision),
  FOREIGN KEY (practice_id, recorded_by) REFERENCES membership(practice_id, user_id),
  CHECK (status <> 'accepted' OR invoice_reference IS NOT NULL)
);

CREATE INDEX charge_handover_latest_idx
  ON charge_handover_event (practice_id, encounter_id, revision, id DESC);

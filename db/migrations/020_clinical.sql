-- Clinical domain tables: encounter identity confirmation, longitudinal patient summary,
-- versioned clinical notes and filing history, private reports and revisions,
-- expected results, and bounded medical-aid information requests/responses.

CREATE TABLE encounter_identity_confirmation (
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  confirmed_by text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (practice_id, encounter_id),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES encounter(practice_id, id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, confirmed_by) REFERENCES membership(practice_id, user_id)
);

CREATE TABLE patient_clinical_summary (
  practice_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  conditions text[] NOT NULL DEFAULT '{}',
  medicines text[] NOT NULL DEFAULT '{}',
  allergy_status text NOT NULL DEFAULT 'unknown',
  allergy_items text[] NOT NULL DEFAULT '{}',
  summary_source text,
  verified_by text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (practice_id, patient_id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, verified_by) REFERENCES membership(practice_id, user_id),
  CHECK (allergy_status IN ('unknown', 'none', 'recorded')),
  CHECK (
    (allergy_status = 'recorded' AND cardinality(allergy_items) > 0)
    OR (allergy_status IN ('unknown', 'none') AND cardinality(allergy_items) = 0)
  )
);

CREATE TABLE clinical_note_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  text text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'signed')),
  amendment_reason text,
  content_sha256 text,
  signed_at timestamptz,
  signed_by_id text,
  signed_by_name text,
  filing_status text CHECK (filing_status IS NULL OR filing_status IN ('pending', 'failed', 'confirmed')),
  filing_reason text,
  filing_updated_by text,
  filing_updated_at timestamptz,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (practice_id, id),
  UNIQUE (practice_id, encounter_id, revision),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES encounter(practice_id, id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, updated_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, signed_by_id) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, filing_updated_by) REFERENCES membership(practice_id, user_id),
  CHECK (
    (status = 'draft' AND signed_at IS NULL AND signed_by_id IS NULL AND content_sha256 IS NULL AND filing_status IS NULL)
    OR (status = 'signed' AND signed_at IS NOT NULL AND signed_by_id IS NOT NULL AND content_sha256 IS NOT NULL AND filing_status IS NOT NULL)
  )
);

CREATE UNIQUE INDEX idx_clinical_note_one_draft
  ON clinical_note_revision (practice_id, encounter_id)
  WHERE status = 'draft';

CREATE INDEX idx_clinical_note_patient_signed
  ON clinical_note_revision (practice_id, patient_id, signed_at DESC, revision DESC)
  WHERE status = 'signed';

CREATE TABLE clinical_note_filing_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  practice_id uuid NOT NULL,
  note_revision_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('failed', 'confirmed')),
  reason text,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (practice_id, note_revision_id) REFERENCES clinical_note_revision(practice_id, id),
  FOREIGN KEY (practice_id, recorded_by) REFERENCES membership(practice_id, user_id)
);

CREATE TABLE clinical_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL REFERENCES practice(id),
  patient_id uuid,
  encounter_id uuid,
  current_revision integer NOT NULL DEFAULT 1 CHECK (current_revision >= 1),
  title text NOT NULL,
  source text NOT NULL,
  report_date date NOT NULL,
  study_reference text,
  site_url text,
  assignee_id text,
  due_at timestamptz,
  status text NOT NULL CHECK (status IN ('unmatched', 'awaiting_review', 'reviewed')),
  critical boolean NOT NULL DEFAULT false,
  action text,
  reviewed_by text,
  reviewed_at timestamptz,
  follow_up text,
  follow_up_due_at timestamptz,
  follow_up_completed_at timestamptz,
  follow_up_completed_by text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (practice_id, id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES encounter(practice_id, id),
  FOREIGN KEY (practice_id, assignee_id) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, reviewed_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, follow_up_completed_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, created_by) REFERENCES membership(practice_id, user_id),
  CHECK (
    (status = 'unmatched' AND patient_id IS NULL)
    OR (status IN ('awaiting_review', 'reviewed') AND patient_id IS NOT NULL)
  ),
  CHECK (encounter_id IS NULL OR patient_id IS NOT NULL),
  CHECK (site_url IS NULL OR study_reference IS NOT NULL)
);

CREATE INDEX idx_clinical_report_patient
  ON clinical_report (practice_id, patient_id, report_date DESC, created_at DESC);

CREATE INDEX idx_clinical_report_assignee
  ON clinical_report (practice_id, assignee_id, status, due_at);

CREATE TABLE clinical_report_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  report_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  title text NOT NULL,
  source text NOT NULL,
  report_date date NOT NULL,
  study_reference text,
  site_url text,
  critical boolean NOT NULL DEFAULT false,
  storage_key text NOT NULL,
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL,
  uploaded_by text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  action text,
  reviewed_by text,
  reviewed_at timestamptz,
  follow_up text,
  follow_up_due_at timestamptz,
  follow_up_completed_at timestamptz,
  follow_up_completed_by text,
  UNIQUE (practice_id, report_id, revision),
  FOREIGN KEY (practice_id, report_id) REFERENCES clinical_report(practice_id, id),
  FOREIGN KEY (practice_id, uploaded_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, reviewed_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, follow_up_completed_by) REFERENCES membership(practice_id, user_id)
);

CREATE TABLE expected_result (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  test text NOT NULL,
  due_at timestamptz NOT NULL,
  assignee_id text NOT NULL,
  report_id uuid,
  matched_by text,
  matched_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (practice_id, id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, assignee_id) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, report_id) REFERENCES clinical_report(practice_id, id),
  FOREIGN KEY (practice_id, matched_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, created_by) REFERENCES membership(practice_id, user_id)
);

CREATE INDEX idx_expected_result_assignee
  ON expected_result (practice_id, assignee_id, due_at);

CREATE INDEX idx_expected_result_patient
  ON expected_result (practice_id, patient_id);

CREATE TABLE scheme_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  reference text NOT NULL,
  title text NOT NULL,
  category text NOT NULL CHECK (category IN ('authorisation', 'benefit', 'claim', 'appeal')),
  recipient text NOT NULL,
  due_at timestamptz NOT NULL,
  clinician_id text,
  state text NOT NULL DEFAULT 'received' CHECK (
    state IN ('received', 'verified', 'awaiting_approval', 'ready', 'uncertain', 'sent', 'acknowledged', 'resolved', 'withdrawn')
  ),
  verified_by text,
  verified_at timestamptz,
  approved_revision integer,
  last_sent_revision integer,
  last_sent_by text,
  last_sent_at timestamptz,
  receipt_reference text,
  receipt_recorded_by text,
  receipt_recorded_at timestamptz,
  decision text,
  decision_recorded_by text,
  decision_recorded_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (practice_id, id),
  FOREIGN KEY (practice_id, patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, clinician_id) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, verified_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, last_sent_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, receipt_recorded_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, decision_recorded_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, created_by) REFERENCES membership(practice_id, user_id)
);

CREATE INDEX idx_scheme_request_practice_due
  ON scheme_request (practice_id, due_at);

CREATE INDEX idx_scheme_request_clinician
  ON scheme_request (practice_id, clinician_id, state);

CREATE TABLE scheme_response_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practice_id uuid NOT NULL,
  request_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  recipient text NOT NULL,
  body text NOT NULL,
  report_id uuid,
  report_revision integer,
  report_sha256 text,
  authority text,
  bound_patient_id uuid,
  bound_category text,
  approval_sha256 text,
  approved_by text,
  approved_at timestamptz,
  invalidated_at timestamptz,
  invalidated_reason text,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (practice_id, request_id, revision),
  FOREIGN KEY (practice_id, request_id) REFERENCES scheme_request(practice_id, id),
  FOREIGN KEY (practice_id, report_id, report_revision) REFERENCES clinical_report_revision(practice_id, report_id, revision),
  FOREIGN KEY (practice_id, bound_patient_id) REFERENCES patient(practice_id, id),
  FOREIGN KEY (practice_id, approved_by) REFERENCES membership(practice_id, user_id),
  FOREIGN KEY (practice_id, updated_by) REFERENCES membership(practice_id, user_id),
  CHECK (
    (report_id IS NULL AND report_revision IS NULL AND report_sha256 IS NULL)
    OR (report_id IS NOT NULL AND report_revision IS NOT NULL AND report_sha256 IS NOT NULL)
  )
);

CREATE TABLE scheme_dispatch_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  practice_id uuid NOT NULL,
  request_id uuid NOT NULL,
  response_revision integer NOT NULL,
  recipient text NOT NULL,
  channel text NOT NULL DEFAULT 'mock_recipient',
  outcome text NOT NULL CHECK (outcome IN ('sent', 'uncertain')),
  sent_by text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (practice_id, request_id, response_revision) REFERENCES scheme_response_revision(practice_id, request_id, revision),
  FOREIGN KEY (practice_id, sent_by) REFERENCES membership(practice_id, user_id)
);

CREATE TABLE scheme_reconciliation_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  practice_id uuid NOT NULL,
  request_id uuid NOT NULL,
  response_revision integer,
  event_type text NOT NULL CHECK (event_type IN ('receipt', 'decision', 'reopen', 'withdraw')),
  receipt_reference text,
  decision text,
  actor_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (practice_id, request_id) REFERENCES scheme_request(practice_id, id),
  FOREIGN KEY (practice_id, actor_id) REFERENCES membership(practice_id, user_id)
);

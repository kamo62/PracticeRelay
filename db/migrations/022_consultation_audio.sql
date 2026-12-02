CREATE TABLE encounter_recording_consent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('granted', 'declined', 'withdrawn')),
  disclosure_version text NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (practice_id, encounter_id, id),
  FOREIGN KEY (practice_id, encounter_id) REFERENCES encounter (practice_id, id),
  FOREIGN KEY (practice_id, recorded_by) REFERENCES membership (practice_id, user_id)
);
CREATE INDEX encounter_recording_consent_latest
  ON encounter_recording_consent (practice_id, encounter_id, sequence DESC);

CREATE TABLE encounter_audio (
  practice_id uuid NOT NULL,
  encounter_id uuid NOT NULL,
  consent_id uuid NOT NULL,
  blob_id text,
  mime_type text NOT NULL CHECK (mime_type IN ('audio/webm', 'audio/mp4', 'audio/ogg')),
  sha256 text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (practice_id, encounter_id, consent_id),
  FOREIGN KEY (practice_id, encounter_id, consent_id) REFERENCES encounter_recording_consent (practice_id, encounter_id, id)
);

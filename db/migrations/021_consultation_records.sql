ALTER TABLE clinical_note_revision
  ADD COLUMN consultation jsonb
  CHECK (consultation IS NULL OR jsonb_typeof(consultation) = 'object');

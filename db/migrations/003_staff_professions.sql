ALTER TABLE membership DROP CONSTRAINT membership_roles_check;
ALTER TABLE membership ADD CONSTRAINT membership_roles_check CHECK (
  cardinality(roles) > 0 AND roles <@ ARRAY['reception','clinician','billing','intake','sender','manager','finance']::text[]
);

ALTER TABLE membership ADD COLUMN profession text CHECK (
  profession IS NULL OR (profession IN ('doctor', 'dentist') AND 'clinician' = ANY(roles))
);

ALTER TABLE invitation ADD COLUMN profession text CHECK (
  profession IS NULL OR (profession IN ('doctor', 'dentist') AND 'clinician' = ANY(roles))
);

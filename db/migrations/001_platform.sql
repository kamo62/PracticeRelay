CREATE TABLE practice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL
);

-- Auth IDs come from Better Auth. Practice-specific access is queried on every request.
CREATE TABLE membership (
  practice_id uuid NOT NULL REFERENCES practice(id),
  user_id text NOT NULL,
  name text NOT NULL,
  roles text[] NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (practice_id, user_id),
  CHECK (cardinality(roles) > 0 AND roles <@ ARRAY['reception','clinician','billing','intake','sender','manager']::text[])
);

CREATE TABLE audit_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  practice_id uuid NOT NULL REFERENCES practice(id),
  actor_id text NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

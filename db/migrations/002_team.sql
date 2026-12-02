ALTER TABLE membership ADD CONSTRAINT one_demo_practice_per_user UNIQUE (user_id);

CREATE TABLE invitation (
  token_hash text PRIMARY KEY,
  practice_id uuid NOT NULL REFERENCES practice(id),
  email text NOT NULL,
  name text NOT NULL,
  roles text[] NOT NULL,
  invited_by text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  consumed_at timestamptz
);
CREATE UNIQUE INDEX invitation_one_pending_per_email ON invitation(email) WHERE consumed_at IS NULL;

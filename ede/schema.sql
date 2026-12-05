-- Apply once to the D1 database bound as EDE_DB on the existing Worker.
-- Survey answers and early-access registrations live in separate tables.
CREATE TABLE IF NOT EXISTS ede_surveys (
  submission_id TEXT PRIMARY KEY,
  answers_json TEXT NOT NULL CHECK (json_valid(answers_json)),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ede_waitlist (
  pending_id TEXT NOT NULL UNIQUE,
  email_hash TEXT NOT NULL UNIQUE,
  email TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed')),
  consented_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  consent_version TEXT NOT NULL,
  expires_at INTEGER,
  CHECK ((status = 'pending' AND email IS NULL AND confirmed_at IS NULL AND expires_at IS NOT NULL)
      OR (status = 'confirmed' AND email IS NOT NULL AND confirmed_at IS NOT NULL AND expires_at IS NULL))
);

CREATE INDEX IF NOT EXISTS ede_waitlist_expiry ON ede_waitlist(status, expires_at);

-- Stores only a keyed hash of the source IP and an expiring count.
CREATE TABLE IF NOT EXISTS ede_rate_limits (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

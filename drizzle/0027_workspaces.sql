-- Spaces: a space id is the value every existing table already stores in owner_id. A personal space has
-- id = the user's id, so existing data becomes each user's personal space with no data moved or copied.
-- Only new tables are added; rollback = DROP these five tables (no existing table or row changes).
CREATE TABLE spaces (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('personal', 'shared')),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CHECK (kind <> 'personal' OR id = created_by)
);
--> statement-breakpoint
CREATE TABLE space_members (
  space_id uuid NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  scope text NOT NULL DEFAULT 'selected' CHECK (scope IN ('all', 'selected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (space_id, user_id)
);
--> statement-breakpoint
-- Exactly one active owner per space.
CREATE UNIQUE INDEX space_members_one_owner ON space_members (space_id) WHERE role = 'owner' AND revoked_at IS NULL;
--> statement-breakpoint
CREATE INDEX space_members_user_idx ON space_members (user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE space_grants (
  space_id uuid NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('goal', 'project', 'epic', 'document')),
  subject_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, user_id, subject_type, subject_id)
);
--> statement-breakpoint
CREATE TABLE space_invites (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  scope text NOT NULL DEFAULT 'selected' CHECK (scope IN ('all', 'selected')),
  grants jsonb NOT NULL DEFAULT '[]',
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at timestamptz
);
--> statement-breakpoint
CREATE INDEX space_invites_space_idx ON space_invites (space_id);
--> statement-breakpoint
CREATE TABLE space_audit (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  kind text NOT NULL,
  target_user_id uuid,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX space_audit_space_idx ON space_audit (space_id, created_at);
--> statement-breakpoint
ALTER TABLE spaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE space_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE space_grants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE space_invites ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE space_audit ENABLE ROW LEVEL SECURITY;

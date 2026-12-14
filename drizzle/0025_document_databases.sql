-- Databases inside a document. A row IS a document (child of the host page): its title is documents.title, and
-- trash/restore, sharing scope and attachments are the document's own. Only data is added; no existing table changes.
CREATE TABLE databases (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES app_owners (owner_id),
  document_id uuid NOT NULL REFERENCES documents (id),
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX databases_document_idx ON databases (document_id);
--> statement-breakpoint
CREATE TABLE database_properties (
  id uuid PRIMARY KEY,
  database_id uuid NOT NULL REFERENCES databases (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  type text NOT NULL CHECK (type IN ('text', 'date', 'number', 'status', 'select', 'checkbox')),
  options jsonb NOT NULL DEFAULT '[]',
  position integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX database_properties_database_idx ON database_properties (database_id);
--> statement-breakpoint
CREATE TABLE database_rows (
  document_id uuid PRIMARY KEY REFERENCES documents (id),
  database_id uuid NOT NULL REFERENCES databases (id) ON DELETE CASCADE,
  position integer NOT NULL DEFAULT 0,
  "values" jsonb NOT NULL DEFAULT '{}'
);
--> statement-breakpoint
CREATE INDEX database_rows_database_idx ON database_rows (database_id, position);
--> statement-breakpoint
ALTER TABLE databases ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE database_properties ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE database_rows ENABLE ROW LEVEL SECURITY;

-- YG-114: uploaded images/PDFs. The bytes live in the private Storage bucket `document-files`; this row is the
-- owner check that guards every read. Body references are `/files/<id>`.
CREATE TABLE document_files (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES app_owners (owner_id),
  document_id uuid NOT NULL REFERENCES documents (id),
  path text NOT NULL UNIQUE,
  mime text NOT NULL,
  size integer NOT NULL CHECK (size > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_files_document_idx ON document_files (document_id);
ALTER TABLE document_files ENABLE ROW LEVEL SECURITY;

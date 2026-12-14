-- YG-113: public read-only link. The token is the capability; null = not shared. documents already has RLS.
ALTER TABLE documents ADD COLUMN share_token text UNIQUE;

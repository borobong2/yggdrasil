ALTER TABLE "databases" ADD COLUMN "view" jsonb DEFAULT '{}'::jsonb NOT NULL;

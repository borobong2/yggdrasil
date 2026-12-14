-- YG-112: Goal → Project → Milestone → Epic → Issue. Projects and milestones are new owner-scoped tables.
-- Existing epics stay where they are: the new epic columns are nullable and nothing is backfilled (null = 미배정).
CREATE TABLE projects (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  goal_id uuid NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  title text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE milestones (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL,
  target_date date,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE milestones ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Removing a project or milestone puts its epics back to 미배정; the epics and their issues are kept.
ALTER TABLE epics ADD COLUMN project_id uuid REFERENCES projects(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE epics ADD COLUMN milestone_id uuid REFERENCES milestones(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX projects_owner_goal_idx ON projects (owner_id, goal_id);
--> statement-breakpoint
CREATE INDEX milestones_owner_project_idx ON milestones (owner_id, project_id);

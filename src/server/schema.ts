import { boolean, date, foreignKey, integer, smallint, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const appOwners = pgTable('app_owners', {
  ownerId: uuid('owner_id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const captures = pgTable('captures', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  text: text('text').notNull(),
  status: text('status').notNull().default('inbox'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const suggestions = pgTable('suggestions', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  captureId: uuid('capture_id').notNull().references(() => captures.id),
  title: text('title').notNull(),
  type: text('type').$type<import('../contracts/items.js').CoreType>().notNull(),
  targetId: uuid('target_id'),
  status: text('status').$type<'pending'>().notNull().default('pending'),
  model: jsonb('model').$type<import('../contracts/items.js').Suggestion['model']>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const deliveryPlanProposals = pgTable('delivery_plan_proposals', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  captureId: uuid('capture_id').notNull().references(() => captures.id),
  status: text('status').$type<import('../contracts/items.js').DeliveryPlanStatus>().notNull().default('pending'),
  design: jsonb('design').$type<import('../contracts/items.js').DeliveryPlanDesign>().notNull(),
  lanes: jsonb('lanes').$type<import('../contracts/items.js').DeliveryPlanLanes>().notNull(),
  model: jsonb('model').$type<import('../contracts/items.js').DeliveryPlanProposal['model']>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const deliveryPlanAcceptances = pgTable('delivery_plan_acceptances', {
  proposalId: uuid('proposal_id').primaryKey().references(() => deliveryPlanProposals.id),
  ownerId: uuid('owner_id').notNull(),
  captureId: uuid('capture_id').notNull().references(() => captures.id),
  documentId: uuid('document_id').notNull().references(() => documents.id),
  goalId: uuid('goal_id').notNull().references(() => goals.id),
  epicId: uuid('epic_id').notNull().references(() => epics.id),
  issueIds: jsonb('issue_ids').$type<string[]>().notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).defaultNow().notNull()
});

export const goals = pgTable('goals', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  title: text('title').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

/** YG-112: Goal → Project → Milestone → Epic. */
export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  goalId: uuid('goal_id').notNull().references(() => goals.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

export const milestones = pgTable('milestones', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  targetDate: date('target_date', { mode: 'string' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

export const epics = pgTable('epics', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  goalId: uuid('goal_id').notNull().references(() => goals.id, { onDelete: 'cascade' }),
  /** YG-112: null = 미배정. A set project is always in goalId's goal, a set milestone always in projectId (moveEpic keeps that). */
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
  milestoneId: uuid('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  /** YG-36: default ticket key prefix for new todos in this epic. */
  keyPrefix: text('key_prefix'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

export const issues = pgTable('issues', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  epicId: uuid('epic_id').notNull().references(() => epics.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  status: text('status').$type<import('../contracts/items.js').IssueStatus>().notNull().default('backlog'),
  position: integer('position').notNull().default(0),
  priority: text('priority').$type<import('../contracts/items.js').Priority>().notNull().default('p3'),
  dueAt: timestamp('due_at', { withTimezone: true }),
  dueAllDay: boolean('due_all_day').notNull().default(false),
  hold: text('hold').$type<import('../contracts/items.js').Hold>(),
  holdReason: text('hold_reason'),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  scheduledAllDay: boolean('scheduled_all_day').notNull().default(false),
  targetAt: timestamp('target_at', { withTimezone: true }),
  targetAllDay: boolean('target_all_day').notNull().default(false),
  notes: text('notes').notNull().default(''),
  estimateMinutes: integer('estimate_minutes'),
  /** YG-43: minutes it really took. */
  actualMinutes: integer('actual_minutes'),
  source: text('source'),
  key: text('key'),
  links: jsonb('links').$type<import('../contracts/items.js').IssueLink[]>().notNull().default([]),
  recurrenceId: uuid('recurrence_id').references(() => recurrences.id, { onDelete: 'set null' }),
  /** Set by the issues_completed_at trigger when status becomes done (unless written explicitly); cleared on reopen. */
  completedAt: timestamp('completed_at', { withTimezone: true }),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
}, (table) => [unique('issues_id_owner_key').on(table.id, table.ownerId), uniqueIndex('issues_owner_key_idx').on(table.ownerId, table.key)]);

export const activities = pgTable('activities', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  actorId: uuid('actor_id').notNull(),
  kind: text('kind').$type<import('../contracts/items.js').Activity['kind']>().notNull(),
  subjectType: text('subject_type').$type<import('../contracts/items.js').Activity['subjectType']>().notNull(),
  subjectId: uuid('subject_id').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const issueEvidence = pgTable('issue_evidence', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  issueId: uuid('issue_id').notNull(),
  url: text('url').notNull(),
  kind: text('kind').$type<import('../contracts/items.js').EvidenceKind>().notNull(),
  status: text('status').$type<import('../contracts/items.js').EvidenceStatus>().notNull().default('linked'),
  state: text('state'),
  ci: text('ci'),
  prNumber: integer('pr_number'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
}, (table) => [foreignKey({ columns: [table.issueId, table.ownerId], foreignColumns: [issues.id, issues.ownerId], name: 'issue_evidence_issue_owner_fkey' }).onDelete('cascade')]);

export const personalAccessTokens = pgTable('personal_access_tokens', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  label: text('label').notNull(),
  tokenHash: text('token_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true })
});

export const documents = pgTable('documents', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => appOwners.ownerId),
  parentId: uuid('parent_id').references((): any => documents.id),
  title: text('title').notNull(),
  body: text('body').notNull().default(''),
  format: text('format').$type<'markdown' | 'html'>().notNull().default('markdown'),
  position: integer('position').notNull().default(0),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  icon: text('icon'),
  shareToken: text('share_token').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

export const documentFiles = pgTable('document_files', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => appOwners.ownerId),
  documentId: uuid('document_id').notNull().references(() => documents.id),
  path: text('path').notNull().unique(),
  mime: text('mime').notNull(),
  size: integer('size').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

// Databases inside a document: a row is a document (child of the host page) keyed by its id.
export const databases = pgTable('databases', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => appOwners.ownerId),
  documentId: uuid('document_id').notNull().references(() => documents.id),
  title: text('title').notNull().default(''),
  /** The saved view (sorts, filters, grouping, hidden columns); read through cleanView. */
  view: jsonb('view').$type<unknown>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const databaseProperties = pgTable('database_properties', {
  id: uuid('id').primaryKey(),
  databaseId: uuid('database_id').notNull().references(() => databases.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: text('type').$type<'text' | 'date' | 'number' | 'status' | 'select' | 'checkbox'>().notNull(),
  options: jsonb('options').$type<{ id: string; name: string; color: string; group?: 'todo' | 'doing' | 'done' }[]>().notNull().default([]),
  position: integer('position').notNull().default(0)
});

export const databaseRows = pgTable('database_rows', {
  documentId: uuid('document_id').primaryKey().references(() => documents.id),
  databaseId: uuid('database_id').notNull().references(() => databases.id, { onDelete: 'cascade' }),
  position: integer('position').notNull().default(0),
  values: jsonb('values').$type<Record<string, unknown>>().notNull().default({})
});

export const documentIssueLinks = pgTable('document_issue_links', {
  documentId: uuid('document_id').notNull().references(() => documents.id, { onDelete: 'cascade' }),
  issueId: uuid('issue_id').notNull().references(() => issues.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

export const ticketCounters = pgTable('ticket_counters', {
  ownerId: uuid('owner_id').notNull(),
  prefix: text('prefix').notNull(),
  nextNumber: integer('next_number').notNull()
}, (table) => [primaryKey({ columns: [table.ownerId, table.prefix] })]);

export const githubRepos = pgTable('github_repos', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  fullName: text('full_name').notNull(),
  prefix: text('prefix').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastEventAt: timestamp('last_event_at', { withTimezone: true }),
  lastStatus: text('last_status')
}, (table) => [unique('github_repos_owner_id_full_name_key').on(table.ownerId, table.fullName)]);

export const githubDeliveries = pgTable('github_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  event: text('event').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull()
});

export const recurrences = pgTable('recurrences', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  freq: text('freq').$type<import('../contracts/items.js').Recurrence['freq']>().notNull(),
  weekdays: text('weekdays').array().$type<import('../contracts/items.js').Weekday[]>(),
  monthDay: smallint('month_day'),
  time: text('time'),
  paused: boolean('paused').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
});

// YG-29 morning briefing. sendTime is Asia/Seoul 'HH:mm'; lastSentDate is the Seoul day of the last scheduled send.
export const briefingSettings = pgTable('briefing_settings', {
  ownerId: uuid('owner_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(true),
  sendTime: text('send_time').notNull().default('07:00'),
  lastSentDate: date('last_sent_date', { mode: 'string' })
});

// Spaces (drizzle/0027). A space id is the owner_id value of every table above; a personal space's id is its user's id.
export const spaces = pgTable('spaces', {
  id: uuid('id').primaryKey(),
  kind: text('kind').$type<'personal' | 'shared'>().notNull(),
  name: text('name').notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  archivedAt: timestamp('archived_at', { withTimezone: true })
});

export const spaceMembers = pgTable('space_members', {
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull(),
  email: text('email').notNull(),
  role: text('role').$type<'owner' | 'editor' | 'viewer'>().notNull(),
  scope: text('scope').$type<'all' | 'selected'>().notNull().default('selected'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true })
}, (table) => [primaryKey({ columns: [table.spaceId, table.userId] })]);

export const spaceGrants = pgTable('space_grants', {
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull(),
  subjectType: text('subject_type').$type<'goal' | 'project' | 'epic' | 'document'>().notNull(),
  subjectId: uuid('subject_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
}, (table) => [primaryKey({ columns: [table.spaceId, table.userId, table.subjectType, table.subjectId] })]);

export const spaceInvites = pgTable('space_invites', {
  id: uuid('id').primaryKey(),
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: text('role').$type<'editor' | 'viewer'>().notNull(),
  scope: text('scope').$type<'all' | 'selected'>().notNull().default('selected'),
  grants: jsonb('grants').$type<{ type: 'goal' | 'project' | 'epic' | 'document'; id: string }[]>().notNull().default([]),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  acceptedBy: uuid('accepted_by'),
  revokedAt: timestamp('revoked_at', { withTimezone: true })
});

export const spaceAudit = pgTable('space_audit', {
  id: uuid('id').primaryKey(),
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').notNull(),
  kind: text('kind').notNull(),
  targetUserId: uuid('target_user_id'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
});

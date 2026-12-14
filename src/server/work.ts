import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Epic, GitHubSummary, Goal, Issue, IssueStatus, Milestone, Priority, Project } from '../contracts/items.js';
import { getDb } from './db.js';
import { epics, goals, issueEvidence, issues, milestones, projects, recurrences } from './schema.js';
import { spawnNext, toRecurrence } from './recurrences.js';
import { allocateKey } from './ticket-keys.js';

const db = getDb();
export class NotFoundError extends Error {}
/** YG-112: a placement that cannot hold (milestone outside the given project). */
export class WorkValidationError extends Error {}

export async function createGoal(ownerId: string, title: string): Promise<Goal> { return goal((await db.insert(goals).values({ id: crypto.randomUUID(), ownerId, title }).returning())[0]!); }
export async function listGoals(ownerId: string): Promise<Goal[]> { return (await db.select().from(goals).where(eq(goals.ownerId, ownerId)).orderBy(desc(goals.createdAt), desc(goals.id))).map(goal); }
export async function getGoal(ownerId: string, id: string): Promise<Goal> { return goal(await goalRow(ownerId, id)); }
export async function updateGoal(ownerId: string, id: string, title: string): Promise<Goal> { return goal(await changed(goals, ownerId, id, { title })); }
export async function deleteGoal(ownerId: string, id: string): Promise<void> { await removed(goals, ownerId, id); }

// YG-112 projects (in a goal) and milestones (in a project, optional target day).
export async function createProject(ownerId: string, goalId: string, title: string): Promise<Project> { await goalRow(ownerId, goalId); return project((await db.insert(projects).values({ id: crypto.randomUUID(), ownerId, goalId, title }).returning())[0]!); }
export async function listProjects(ownerId: string): Promise<Project[]> { return (await db.select().from(projects).where(eq(projects.ownerId, ownerId)).orderBy(asc(projects.createdAt), asc(projects.id))).map(project); }
export async function updateProject(ownerId: string, id: string, title: string): Promise<Project> { return project(await changed(projects, ownerId, id, { title })); }
export async function createMilestone(ownerId: string, projectId: string, title: string, targetDate: string | null = null): Promise<Milestone> { await projectRow(ownerId, projectId); return milestone((await db.insert(milestones).values({ id: crypto.randomUUID(), ownerId, projectId, title, targetDate }).returning())[0]!); }
export async function listMilestones(ownerId: string): Promise<Milestone[]> { return (await db.select().from(milestones).where(eq(milestones.ownerId, ownerId)).orderBy(sql`${milestones.targetDate} ASC NULLS LAST`, asc(milestones.createdAt), asc(milestones.id))).map(milestone); }
export async function updateMilestone(ownerId: string, id: string, changes: Partial<{ title: string; targetDate: string | null }>): Promise<Milestone> { return milestone(await changed(milestones, ownerId, id, changes)); }

/** YG-112 placement: undefined = leave as is, null = 미배정. Omitting `goalId` places by project/milestone. */
export type EpicPlace = { projectId?: string | null; milestoneId?: string | null };
export async function createEpic(ownerId: string, goalId: string | null, title: string, place: EpicPlace = {}): Promise<Epic> {
  const at = await placement(ownerId, place);
  if (goalId && at.goalId && goalId !== at.goalId) throw new WorkValidationError('Project is in another goal');
  const parent = at.goalId ?? goalId;
  if (!parent) throw new WorkValidationError('Pass goalId, projectId or milestoneId');
  await goalRow(ownerId, parent);
  return epic((await db.insert(epics).values({ id: crypto.randomUUID(), ownerId, goalId: parent, title, projectId: at.projectId ?? null, milestoneId: at.milestoneId ?? null }).returning())[0]!);
}
export async function listEpics(ownerId: string): Promise<Epic[]> { return (await db.select().from(epics).where(eq(epics.ownerId, ownerId)).orderBy(desc(epics.createdAt), desc(epics.id))).map(epic); }
export async function getEpic(ownerId: string, id: string): Promise<Epic> { return epic(await epicRow(ownerId, id)); }
/** Renames and/or moves an epic. Moving into a project of another goal moves the epic (and its issues' area) to that goal. Issues, keys and history stay. */
export async function updateEpic(ownerId: string, id: string, changes: { title?: string } & EpicPlace): Promise<Epic> {
  const { title, ...place } = changes;
  const current = await epicRow(ownerId, id);
  const at = place.projectId === undefined && place.milestoneId === undefined ? {} : await placement(ownerId, place, current);
  return epic(await changed(epics, ownerId, id, { ...(title ? { title } : {}), ...at }));
}

/**
 * Where an epic lands: a milestone implies its project, a project implies its goal. A new project without a milestone is 마일스톤 미배정;
 * `milestoneId: null` alone keeps the current project; `projectId: null` makes it fully 미배정 in its current goal.
 */
async function placement(ownerId: string, place: EpicPlace, current?: { projectId: string | null }): Promise<{ goalId?: string; projectId?: string | null; milestoneId?: string | null }> {
  if (place.milestoneId) {
    const row = await milestoneRow(ownerId, place.milestoneId);
    if (place.projectId !== undefined && place.projectId !== row.projectId) throw new WorkValidationError('Milestone is not in that project');
    const parent = await projectRow(ownerId, row.projectId);
    return { goalId: parent.goalId, projectId: parent.id, milestoneId: row.id };
  }
  if (place.projectId) { const row = await projectRow(ownerId, place.projectId); return { goalId: row.goalId, projectId: row.id, milestoneId: null }; }
  if (place.projectId === null) return { projectId: null, milestoneId: null };
  return place.milestoneId === null ? { projectId: current?.projectId ?? null, milestoneId: null } : {};
}
export async function deleteEpic(ownerId: string, id: string): Promise<void> { await removed(epics, ownerId, id); }

/** `prefix` undefined = the epic's default (YG-36), null = no key. */
export async function createIssue(ownerId: string, epicId: string, title: string, priority: Priority, dueAt: Date | null, prefix?: string | null): Promise<Issue> {
  const { keyPrefix } = await epicRow(ownerId, epicId);
  const value = prefix === undefined ? keyPrefix : prefix;
  return db.transaction(async (tx) => {
    const last = (await tx.select({ position: issues.position }).from(issues).where(and(eq(issues.ownerId, ownerId), eq(issues.status, 'backlog'))).orderBy(desc(issues.position)).limit(1))[0];
    const key = value ? await allocateKey(tx, ownerId, value) : null;
    return issue((await tx.insert(issues).values({ id: crypto.randomUUID(), ownerId, epicId, title, priority, dueAt, key, position: (last?.position ?? -1) + 1 }).returning())[0]!);
  });
}
export async function listIssues(ownerId: string): Promise<Issue[]> {
  const [rows, github] = await Promise.all([db.select({ issue: issues, recurrence: recurrences }).from(issues).leftJoin(recurrences, eq(issues.recurrenceId, recurrences.id)).where(and(eq(issues.ownerId, ownerId), isNull(issues.archivedAt))).orderBy(asc(issues.status), asc(issues.position), asc(issues.id)), githubSummaries(ownerId)]);
  return rows.map((row) => ({ ...issue(row.issue), github: github.get(row.issue.id) ?? null, recurrence: toRecurrence(row.recurrence) }));
}

/** YG-44: the board's GitHub chips (PR number/state/url + CI, deploy) on todos read over MCP. */
export async function withGitHub<T extends Issue>(ownerId: string, todos: T[]): Promise<T[]> {
  if (!todos.length) return todos;
  const github = await githubSummaries(ownerId, todos.map((todo) => todo.id));
  return todos.map((todo) => ({ ...todo, github: github.get(todo.id) ?? null }));
}

/** Latest PR and successful deploy per issue, from webhook-written evidence (YG-24). `issueIds` narrows it to those issues. */
async function githubSummaries(ownerId: string, issueIds?: string[]): Promise<Map<string, GitHubSummary>> {
  const rows = await db.select().from(issueEvidence).where(and(eq(issueEvidence.ownerId, ownerId), inArray(issueEvidence.kind, ['github_pr', 'deployment']), issueIds && inArray(issueEvidence.issueId, issueIds))).orderBy(desc(issueEvidence.createdAt), desc(issueEvidence.id));
  const out = new Map<string, GitHubSummary>();
  for (const row of rows) {
    const summary = out.get(row.issueId) ?? { pr: null, deploy: null };
    if (row.kind === 'github_pr' && !summary.pr && row.prNumber && row.state) summary.pr = { number: row.prNumber, url: row.url, state: row.state, ci: row.ci };
    if (row.kind === 'deployment' && !summary.deploy && row.state === 'success') summary.deploy = { url: row.url, state: row.state };
    if (summary.pr || summary.deploy) out.set(row.issueId, summary);
  }
  return out;
}
export async function getIssue(ownerId: string, id: string): Promise<Issue> { return issue(await issueRow(ownerId, id)); }
export async function updateIssue(ownerId: string, id: string, input: Partial<{ title: string; status: IssueStatus; priority: Priority; dueAt: Date | null }>): Promise<Issue> {
  // This legacy route takes instants only, so a new due date is always timed (YG-38).
  const changes = input.dueAt === undefined ? input : { ...input, dueAllDay: false };
  if (changes.status !== 'done') return issue(await changed(issues, ownerId, id, changes));
  // Completing here must also roll a recurring series forward (YG-28), atomically with the status change.
  return db.transaction(async (tx) => {
    const before = (await tx.select({ status: issues.status }).from(issues).where(and(eq(issues.id, id), eq(issues.ownerId, ownerId))).for('update'))[0];
    const row = (await tx.update(issues).set({ ...changes, updatedAt: new Date() }).where(and(eq(issues.id, id), eq(issues.ownerId, ownerId))).returning())[0];
    if (!before || !row) throw new NotFoundError();
    if (before.status !== 'done') await spawnNext(tx, row, { via: 'ui' });
    return issue(row);
  });
}
export async function deleteIssue(ownerId: string, id: string): Promise<void> { await removed(issues, ownerId, id); }

async function goalRow(ownerId: string, id: string) { const row = (await db.select().from(goals).where(and(eq(goals.id, id), eq(goals.ownerId, ownerId))).limit(1))[0]; if (!row) throw new NotFoundError(); return row; }
async function projectRow(ownerId: string, id: string) { const row = (await db.select().from(projects).where(and(eq(projects.id, id), eq(projects.ownerId, ownerId))).limit(1))[0]; if (!row) throw new NotFoundError(); return row; }
async function milestoneRow(ownerId: string, id: string) { const row = (await db.select().from(milestones).where(and(eq(milestones.id, id), eq(milestones.ownerId, ownerId))).limit(1))[0]; if (!row) throw new NotFoundError(); return row; }
async function epicRow(ownerId: string, id: string) { const row = (await db.select().from(epics).where(and(eq(epics.id, id), eq(epics.ownerId, ownerId))).limit(1))[0]; if (!row) throw new NotFoundError(); return row; }
async function issueRow(ownerId: string, id: string) { const row = (await db.select().from(issues).where(and(eq(issues.id, id), eq(issues.ownerId, ownerId))).limit(1))[0]; if (!row) throw new NotFoundError(); return row; }

async function changed(table: typeof goals, ownerId: string, id: string, changes: Partial<{ title: string }>): Promise<typeof goals.$inferSelect>;
async function changed(table: typeof epics, ownerId: string, id: string, changes: Partial<{ title: string; goalId: string; projectId: string | null; milestoneId: string | null }>): Promise<typeof epics.$inferSelect>;
async function changed(table: typeof projects, ownerId: string, id: string, changes: Partial<{ title: string }>): Promise<typeof projects.$inferSelect>;
async function changed(table: typeof milestones, ownerId: string, id: string, changes: Partial<{ title: string; targetDate: string | null }>): Promise<typeof milestones.$inferSelect>;
async function changed(table: typeof issues, ownerId: string, id: string, changes: Partial<{ title: string; status: IssueStatus; priority: Priority; dueAt: Date | null; dueAllDay: boolean }>): Promise<typeof issues.$inferSelect>;
async function changed(table: typeof goals | typeof epics | typeof issues | typeof projects | typeof milestones, ownerId: string, id: string, changes: object) {
  const row = (await db.update(table).set({ ...changes, updatedAt: new Date() }).where(and(eq(table.id, id), eq(table.ownerId, ownerId))).returning())[0];
  if (!row) throw new NotFoundError();
  return row;
}

async function removed(table: typeof goals | typeof epics | typeof issues, ownerId: string, id: string): Promise<void> {
  if (!(await db.delete(table).where(and(eq(table.id, id), eq(table.ownerId, ownerId))).returning({ id: table.id }))[0]) throw new NotFoundError();
}

function goal(row: typeof goals.$inferSelect): Goal { return { id: row.id, title: row.title, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() }; }
function epic(row: typeof epics.$inferSelect): Epic { return { ...goal(row), goalId: row.goalId, keyPrefix: row.keyPrefix, projectId: row.projectId, milestoneId: row.milestoneId }; }
function project(row: typeof projects.$inferSelect): Project { return { ...goal(row), goalId: row.goalId }; }
function milestone(row: typeof milestones.$inferSelect): Milestone { return { ...goal(row), projectId: row.projectId, targetDate: row.targetDate }; }
export function issue(row: typeof issues.$inferSelect): Issue { return { id: row.id, title: row.title, epicId: row.epicId, status: row.status, position: row.position, priority: row.priority, dueAt: row.dueAt?.toISOString() ?? null, dueAllDay: row.dueAllDay, hold: row.hold, holdReason: row.holdReason, scheduledAt: row.scheduledAt?.toISOString() ?? null, scheduledAllDay: row.scheduledAllDay, targetAt: row.targetAt?.toISOString() ?? null, targetAllDay: row.targetAllDay, notes: row.notes, estimateMinutes: row.estimateMinutes, actualMinutes: row.actualMinutes, source: row.source, key: row.key, links: row.links, completedAt: row.completedAt?.toISOString() ?? null, archivedAt: row.archivedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() }; }

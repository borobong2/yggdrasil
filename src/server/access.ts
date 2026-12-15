import { AsyncLocalStorage } from 'node:async_hooks';
import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import { getDb } from './db.js';
import type { GrantTarget } from './grant-targets.js';
import { issues } from './schema.js';

/**
 * What a member may read and write inside one space (YG-138). Every answer is computed from the database on each call
 * (no cache): a move, a trash, a restore or a grant change applies to the very next call.
 *
 * scope all (and the owner): the whole space. scope selected: the subjects in space_grants, by stable id.
 * - goal: the goal and every project, milestone, epic and issue under it, present and future.
 * - project: the project, its milestones, and the epics (with their issues) placed in it. The goal is title-only.
 * - epic: the epic and its issues. Its goal, project and milestone are title-only.
 * - document: the page and every page below it (database rows are child pages), their databases and files.
 * Title-only ancestors (breadcrumbs) are not readable here: canRead says false for them.
 * Links are not followed: an issue in scope does not open the documents linked to it, nor the reverse.
 * Trash (contract v1.3, v1.4): an archived page under a granted page stays in scope (the trash shows it, an editor can
 * restore it), but with scope selected what hangs off a page (databases with their properties and rows, files)
 * counts only while its host page is live: trashing the host takes them out, restoring brings them back. Scope all
 * (and the owner) is the whole space, trash included (v1.4). A restore that puts a page back at the
 * top level takes it out of scope.
 */
export type SpaceCtx = { spaceId: string; userId: string; role: 'owner' | 'editor' | 'viewer'; scope: 'all' | 'selected' };
export type SubjectType = 'goal' | 'project' | 'milestone' | 'epic' | 'issue' | 'document' | 'database' | 'file';
export type Subject = { type: SubjectType; id: string };

/** Pages deeper than this below their granted ancestor are out of scope (the walk stops). Same bound both ways. */
export const MAX_DOCUMENT_DEPTH = 64;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const db = () => getDb();
export const whole = (ctx: SpaceCtx) => ctx.role === 'owner' || ctx.scope === 'all';

/** A grant source: a subquery yielding (subject_type, subject_id) rows. */
export type GrantSource = SQL;
function memberGrants(ctx: SpaceCtx): GrantSource {
  return sql`SELECT subject_type, subject_id FROM space_grants WHERE space_id = ${ctx.spaceId} AND user_id = ${ctx.userId}`;
}
/** An unsaved selection (the owner's preview) as a grant source: the same rules as saved grants. */
export function listedGrants(grants: GrantTarget[]): GrantSource {
  if (!grants.length) return sql`SELECT NULL::text AS subject_type, NULL::uuid AS subject_id WHERE false`;
  return sql`SELECT subject_type, subject_id::uuid FROM (VALUES ${sql.join(grants.map((grant) => sql`(${grant.type}::text, ${grant.id}::text)`), sql`, `)}) AS v(subject_type, subject_id)`;
}
const granted = (source: GrantSource, type: string, column: SQL) =>
  sql`EXISTS (SELECT 1 FROM (${source}) AS g WHERE g.subject_type = ${type} AND g.subject_id = ${column})`;

// Planning rows: the FROM clause (row alias x) and the in-scope condition, per type. Owner ids are checked on x.
const epicIn = (source: GrantSource, e: string) =>
  sql`(${granted(source, 'epic', sql.raw(`${e}.id`))} OR ${granted(source, 'project', sql.raw(`${e}.project_id`))} OR ${granted(source, 'goal', sql.raw(`${e}.goal_id`))})`;
const planning = {
  goal: { from: sql`goals x`, in: (source: GrantSource) => granted(source, 'goal', sql`x.id`) },
  project: { from: sql`projects x`, in: (source: GrantSource) => sql`(${granted(source, 'project', sql`x.id`)} OR ${granted(source, 'goal', sql`x.goal_id`)})` },
  milestone: { from: sql`milestones x JOIN projects p ON p.id = x.project_id AND p.owner_id = x.owner_id`, in: (source: GrantSource) => sql`(${granted(source, 'project', sql`p.id`)} OR ${granted(source, 'goal', sql`p.goal_id`)})` },
  epic: { from: sql`epics x`, in: (source: GrantSource) => epicIn(source, 'x') },
  issue: { from: sql`issues x JOIN epics e ON e.id = x.epic_id AND e.owner_id = x.owner_id`, in: (source: GrantSource) => epicIn(source, 'e') }
} as const;
export type PlanningType = keyof typeof planning;

/** The pages in scope for a grant source: granted pages and everything below them, archived ones included. */
// A row page whose database's host page is in the trash (the row went with it).
const trashedRow = (page: SQL) => sql`EXISTS (SELECT 1 FROM database_rows r JOIN databases b ON b.id = r.database_id JOIN documents h ON h.id = b.document_id
  WHERE r.document_id = ${page} AND h.archived_at IS NOT NULL)`;

function documentTree(spaceId: string, source: GrantSource): SQL {
  return sql`WITH RECURSIVE tree(id, depth) AS (
      SELECT d.id, 0 FROM documents d WHERE d.owner_id = ${spaceId} AND ${granted(source, 'document', sql`d.id`)}
      UNION SELECT d.id, t.depth + 1 FROM documents d JOIN tree t ON d.parent_id = t.id WHERE d.owner_id = ${spaceId} AND t.depth < ${MAX_DOCUMENT_DEPTH}
    ) SELECT DISTINCT t.id FROM tree t WHERE NOT ${trashedRow(sql`t.id`)}`;
}

/** A WHERE condition on the `issues` table (unaliased) for the issues this member may read; undefined = no limit. */
export async function readableIssueFilter(ctx: SpaceCtx): Promise<SQL | undefined> {
  if (whole(ctx)) return undefined;
  return sql`(${issues.ownerId} = ${ctx.spaceId} AND EXISTS (SELECT 1 FROM epics e WHERE e.id = ${issues.epicId} AND e.owner_id = ${ctx.spaceId} AND ${epicIn(memberGrants(ctx), 'e')}))`;
}

/** Ids of the pages this member may read (database row pages included), or 'all'. */
export async function readableDocumentIds(ctx: SpaceCtx): Promise<Set<string> | 'all'> {
  if (whole(ctx)) return 'all';
  return documentIds(ctx.spaceId, memberGrants(ctx));
}
export async function documentIds(spaceId: string, source: GrantSource): Promise<Set<string>> {
  const { rows } = await db().execute<{ id: string }>(documentTree(spaceId, source));
  return new Set(rows.map((row) => row.id));
}

/** Planning rows of one type in scope for a grant source, as (id, title). */
export async function planningRows(spaceId: string, type: PlanningType, source: GrantSource): Promise<{ id: string; title: string }[]> {
  const { from, in: inScope } = planning[type];
  const { rows } = await db().execute<{ id: string; title: string }>(sql`SELECT x.id, x.title FROM ${from} WHERE x.owner_id = ${spaceId} AND ${inScope(source)} ORDER BY x.created_at, x.id`);
  return rows;
}

/** Whether the subject exists in this space and lies in the member's scope. Title-only ancestors: false. */
export async function canRead(ctx: SpaceCtx, subject: Subject): Promise<boolean> {
  if (typeof subject?.id !== 'string' || !uuid.test(subject.id)) return false;
  const all = whole(ctx);
  const source = memberGrants(ctx);
  const { type, id } = subject;
  if (Object.hasOwn(planning, type)) {
    const { from, in: inScope } = planning[type as PlanningType];
    return exists(sql`SELECT 1 FROM ${from} WHERE x.id = ${id} AND x.owner_id = ${ctx.spaceId} AND ${all ? sql`true` : inScope(source)}`);
  }
  if (type === 'database' || type === 'file') {
    const table = sql.raw(type === 'database' ? 'databases' : 'document_files');
    const { rows } = await db().execute<{ document_id: string; live: boolean }>(sql`SELECT x.document_id, h.archived_at IS NULL AS live
      FROM ${table} x JOIN documents h ON h.id = x.document_id WHERE x.id = ${id} AND x.owner_id = ${ctx.spaceId}`);
    if (!rows[0] || !all && !rows[0].live) return false; // live host: selected only (v1.4: scope all includes trash)
    return canRead(ctx, { type: 'document', id: rows[0].document_id });
  }
  if (type !== 'document') return false;
  if (all) return exists(sql`SELECT 1 FROM documents WHERE id = ${id} AND owner_id = ${ctx.spaceId}`);
  // The page's ancestor chain, bounded like documentTree: granted at distance <= MAX_DOCUMENT_DEPTH.
  return exists(sql`WITH RECURSIVE up(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM documents WHERE id = ${id} AND owner_id = ${ctx.spaceId}
      UNION ALL SELECT d.id, d.parent_id, u.depth + 1 FROM documents d JOIN up u ON d.id = u.parent_id WHERE d.owner_id = ${ctx.spaceId} AND u.depth < ${MAX_DOCUMENT_DEPTH}
    ) SELECT 1 FROM up WHERE ${granted(source, 'document', sql`up.id`)} AND NOT ${trashedRow(sql`${id}::uuid`)}`);
}

/** Read access plus a writing role: a viewer never writes. A move needs canWrite(subject) and canCreateUnder(target). */
export async function canWrite(ctx: SpaceCtx, subject: Subject): Promise<boolean> {
  return ctx.role !== 'viewer' && canRead(ctx, subject);
}

/**
 * Whether the member may create something under `parent` (a project under a goal, an epic under a project or milestone,
 * an issue under an epic, a page, database or file under a page, a row in a database), or at the top level (null):
 * only with the whole space. Moving out of scope is creating under a parent outside it, so it is refused too.
 */
export async function canCreateUnder(ctx: SpaceCtx, parent: Subject | null): Promise<boolean> {
  if (ctx.role === 'viewer') return false;
  return parent === null ? whole(ctx) : canRead(ctx, parent);
}

/**
 * YG-139. The member context of the current request, set by spaceAuth for every space route. Code that reads issues by
 * name or in bulk (todo lists, name resolution) narrows itself through it; outside a request (MCP, scripts) it is unset
 * and nothing is narrowed (those run as the owner of a personal space only).
 */
export const requestScope = new AsyncLocalStorage<SpaceCtx>();
/** The current request's context when it is narrower than the whole space (scope selected), else undefined. */
export function limitedScope(): SpaceCtx | undefined {
  const ctx = requestScope.getStore();
  return ctx && !whole(ctx) ? ctx : undefined;
}

/**
 * A WHERE condition: the `type` row whose id `column` holds is readable (canRead's rule, in SQL, for lists and joins).
 * undefined = no limit (no context, the owner, scope all).
 */
export function readableWhere(ctx: SpaceCtx | undefined, type: PlanningType | 'document', column: SQL | AnyColumn): SQL | undefined {
  if (!ctx || whole(ctx)) return undefined;
  if (type === 'document') return sql`${column} IN (${documentTree(ctx.spaceId, memberGrants(ctx))})`;
  const { from, in: inScope } = planning[type];
  return sql`EXISTS (SELECT 1 FROM ${from} WHERE x.id = ${column} AND x.owner_id = ${ctx.spaceId} AND ${inScope(memberGrants(ctx))})`;
}

/** Ids of the readable rows of one planning type, or 'all'. */
export async function readableIds(ctx: SpaceCtx, type: PlanningType): Promise<Set<string> | 'all'> {
  if (whole(ctx)) return 'all';
  return new Set((await planningRows(ctx.spaceId, type, memberGrants(ctx))).map((row) => row.id));
}

async function exists(query: SQL): Promise<boolean> {
  const { rows } = await db().execute(sql`SELECT EXISTS (${query}) AS ok`);
  return (rows[0] as { ok: boolean } | undefined)?.ok === true;
}

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { documentIds, type GrantSource, listedGrants, MAX_DOCUMENT_DEPTH, planningRows, type PlanningType } from './access.js';
import { getDb } from './db.js';
import { type GrantTarget, validGrantTargets } from './grant-targets.js';
import { databaseRows, databases, documentFiles, documentIssueLinks, documents, epics, goals, issues, projects, spaceAudit, spaceGrants, spaceMembers } from './schema.js';

// ponytail: preview lists are capped; the counts are exact. Raise LIST_CAP if owners need longer lists.
const LIST_CAP = 50;
type Item = { id: string; title: string };
type Listed = { count: number; items: Item[] };
export type GrantSubject = GrantTarget & { title: string | null; path: string[] };
export type GrantPreview = {
  subjects: GrantSubject[];
  included: Record<'goals' | 'projects' | 'milestones' | 'epics' | 'issues' | 'documents', Listed> & { rows: number; databases: number; files: number };
  /** Pages in scope that already have a public link: anyone with the link can read them, whatever the scope. */
  publicLinks: Item[];
  /** Linked across the scope boundary: the other side stays out of scope (links are not followed). Owner-only response. */
  excludedLinks: Listed;
};

const db = () => getDb();
const listed = (rows: Item[]): Listed => ({ count: rows.length, items: rows.slice(0, LIST_CAP) });

/** An active non-owner member of the space (the only users grants apply to). */
export async function grantMember(spaceId: string, userId: string): Promise<boolean> {
  const [row] = await db().select({ role: spaceMembers.role }).from(spaceMembers)
    .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId), isNull(spaceMembers.revokedAt)));
  return !!row && row.role !== 'owner';
}

export async function memberGrants(spaceId: string, userId: string): Promise<GrantTarget[]> {
  return db().select({ type: spaceGrants.subjectType, id: spaceGrants.subjectId }).from(spaceGrants)
    .where(and(eq(spaceGrants.spaceId, spaceId), eq(spaceGrants.userId, userId))).orderBy(spaceGrants.createdAt, spaceGrants.subjectType, spaceGrants.subjectId);
}

export class GrantValidationError extends Error {}

/** Replaces the member's grants with exactly `grants` (all must be valid targets in this space) and records it. */
export async function setMemberGrants(spaceId: string, actorId: string, userId: string, grants: GrantTarget[]): Promise<GrantTarget[]> {
  return db().transaction(async (tx) => {
    const valid = await validGrantTargets(spaceId, grants, tx);
    if (valid.length !== grants.length) throw new GrantValidationError('Invalid grant target');
    const before = await tx.select({ type: spaceGrants.subjectType, id: spaceGrants.subjectId }).from(spaceGrants)
      .where(and(eq(spaceGrants.spaceId, spaceId), eq(spaceGrants.userId, userId)));
    await tx.delete(spaceGrants).where(and(eq(spaceGrants.spaceId, spaceId), eq(spaceGrants.userId, userId)));
    if (valid.length) await tx.insert(spaceGrants).values(valid.map((grant) => ({ spaceId, userId, subjectType: grant.type, subjectId: grant.id })));
    await tx.insert(spaceAudit).values({ id: crypto.randomUUID(), spaceId, actorId, kind: 'member.grant', targetUserId: userId, payload: { before, after: valid } });
    return valid;
  });
}

/** What a selection of grants opens to a member right now, for the owner to check before or after saving. */
export async function previewGrants(spaceId: string, grants: GrantTarget[]): Promise<GrantPreview> {
  const source: GrantSource = listedGrants(grants);
  const planning = async (type: PlanningType, live = false) => {
    const rows = await planningRows(spaceId, type, source);
    if (!live || !rows.length) return listed(rows);
    const archived = new Set((await db().select({ id: issues.id }).from(issues).where(and(inArray(issues.id, rows.map((row) => row.id)), sql`${issues.archivedAt} IS NOT NULL`))).map((row) => row.id));
    return listed(rows.filter((row) => !archived.has(row.id)));
  };
  const ids = [...await documentIds(spaceId, source)];
  const pages = ids.length ? await db().select({ id: documents.id, title: documents.title, shareToken: documents.shareToken, row: databaseRows.documentId })
    .from(documents).leftJoin(databaseRows, eq(databaseRows.documentId, documents.id))
    .where(and(inArray(documents.id, ids), isNull(documents.archivedAt))).orderBy(documents.createdAt, documents.id) : [];
  // Like the page lists: databases and files on live pages only (a trashed page's come back with it).
  const live = pages.map((page) => page.id);
  const count = async (table: typeof databases | typeof documentFiles) => live.length
    ? (await db().select({ n: sql<number>`count(*)::int` }).from(table).where(and(eq(table.ownerId, spaceId), inArray(table.documentId, live))))[0]!.n : 0;
  const issueRows = await planning('issue', true);
  return {
    subjects: await describe(spaceId, grants),
    included: {
      goals: await planning('goal'), projects: await planning('project'), milestones: await planning('milestone'), epics: await planning('epic'),
      issues: issueRows, documents: listed(pages.filter((page) => !page.row).map(({ id, title }) => ({ id, title }))),
      rows: pages.filter((page) => page.row).length, databases: await count(databases), files: await count(documentFiles)
    },
    publicLinks: pages.filter((page) => page.shareToken).map(({ id, title }) => ({ id, title })),
    excludedLinks: listed(await excludedLinks(spaceId, new Set(ids), new Set((await planningRows(spaceId, 'issue', source)).map((row) => row.id))))
  };
}

/** Each link with one side in scope and the other outside: the outside side, which the member will not get. */
async function excludedLinks(spaceId: string, pages: Set<string>, inIssues: Set<string>): Promise<Item[]> {
  if (!pages.size && !inIssues.size) return [];
  const links = await db().select({ documentId: documents.id, documentTitle: documents.title, issueId: issues.id, issueTitle: issues.title })
    .from(documentIssueLinks).innerJoin(documents, eq(documents.id, documentIssueLinks.documentId)).innerJoin(issues, eq(issues.id, documentIssueLinks.issueId))
    .where(and(eq(documents.ownerId, spaceId), eq(issues.ownerId, spaceId), isNull(documents.archivedAt), isNull(issues.archivedAt)));
  const out = new Map<string, Item>();
  for (const link of links) {
    if (pages.has(link.documentId) && !inIssues.has(link.issueId)) out.set(`issue:${link.issueId}`, { id: link.issueId, title: link.issueTitle });
    if (inIssues.has(link.issueId) && !pages.has(link.documentId)) out.set(`document:${link.documentId}`, { id: link.documentId, title: link.documentTitle });
  }
  return [...out.values()];
}

/** Each grant's current title and breadcrumb (goal › project, or the page's ancestors); a vanished subject has title null. */
async function describe(spaceId: string, grants: GrantTarget[]): Promise<GrantSubject[]> {
  return Promise.all(grants.map(async (grant): Promise<GrantSubject> => {
    if (grant.type === 'document') {
      const { rows } = await db().execute<{ title: string; depth: number }>(sql`WITH RECURSIVE up(id, parent_id, title, depth) AS (
          SELECT id, parent_id, title, 0 FROM documents WHERE id = ${grant.id} AND owner_id = ${spaceId}
          UNION ALL SELECT d.id, d.parent_id, d.title, u.depth + 1 FROM documents d JOIN up u ON d.id = u.parent_id WHERE d.owner_id = ${spaceId} AND u.depth < ${MAX_DOCUMENT_DEPTH}
        ) SELECT title, depth FROM up ORDER BY depth DESC`);
      return { ...grant, title: rows.at(-1)?.title ?? null, path: rows.slice(0, -1).map((row) => row.title) };
    }
    if (grant.type === 'goal') {
      const [row] = await db().select({ title: goals.title }).from(goals).where(and(eq(goals.id, grant.id), eq(goals.ownerId, spaceId)));
      return { ...grant, title: row?.title ?? null, path: [] };
    }
    if (grant.type === 'project') {
      const [row] = await db().select({ title: projects.title, goal: goals.title }).from(projects).innerJoin(goals, eq(goals.id, projects.goalId))
        .where(and(eq(projects.id, grant.id), eq(projects.ownerId, spaceId)));
      return { ...grant, title: row?.title ?? null, path: row ? [row.goal] : [] };
    }
    const [row] = await db().select({ title: epics.title, goal: goals.title, project: projects.title }).from(epics).innerJoin(goals, eq(goals.id, epics.goalId))
      .leftJoin(projects, eq(projects.id, epics.projectId)).where(and(eq(epics.id, grant.id), eq(epics.ownerId, spaceId)));
    return { ...grant, title: row?.title ?? null, path: row ? [row.goal, ...row.project ? [row.project] : []] : [] };
  }));
}

import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { canCreateUnder, canRead, canWrite, MAX_DOCUMENT_DEPTH, readableDocumentIds, readableIssueFilter, type SpaceCtx, type Subject } from '../src/server/access.js';
import { createDatabase, createRow } from '../src/server/databases.js';
import { getDb } from '../src/server/db.js';
import { archiveDocument, createDocument, linkIssue, moveDocument, restoreDocument } from '../src/server/documents.js';
import { validGrantTargets } from '../src/server/grant-targets.js';
import { issues } from '../src/server/schema.js';
import { createSpace } from '../src/server/spaces.js';
import { createEpic, createGoal, createIssue, createMilestone, createProject, updateEpic } from '../src/server/work.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-0000000138b0';

let S: string, T: string;
// The synthetic tree in S (and a look-alike in T); ids filled in beforeAll.
const id: Record<string, string> = {};

async function grant(...grants: [string, string][]) {
  await pool.query('DELETE FROM space_grants WHERE space_id = $1 AND user_id = $2', [S, B]);
  for (const [type, key] of grants) await pool.query('INSERT INTO space_grants (space_id, user_id, subject_type, subject_id) VALUES ($1, $2, $3, $4)', [S, B, type, id[key]]);
}
const ctx = (role: SpaceCtx['role'] = 'viewer', scope: SpaceCtx['scope'] = 'selected'): SpaceCtx => ({ spaceId: S, userId: B, role, scope });
const subject = (type: Subject['type'], key: string): Subject => ({ type, id: id[key]! });
async function readable(c: SpaceCtx, pairs: [Subject['type'], string][]) {
  const out: string[] = [];
  for (const [type, key] of pairs) if (await canRead(c, subject(type, key))) out.push(key);
  return out;
}
async function issueKeys(c: SpaceCtx) {
  const filter = await readableIssueFilter(c);
  const rows = await getDb().select({ id: issues.id }).from(issues).where(and(eq(issues.ownerId, S), filter));
  return keysOf(rows.map((row) => row.id));
}
const keysOf = (ids: Iterable<string>) => [...ids].map((value) => Object.keys(id).find((key) => id[key] === value) ?? value).sort();
async function docKeys(c: SpaceCtx) {
  const ids = await readableDocumentIds(c);
  return ids === 'all' ? 'all' : keysOf(ids);
}
const planning: [Subject['type'], string][] = [['goal', 'G1'], ['goal', 'G2'], ['project', 'P1'], ['project', 'P2'], ['milestone', 'M1'], ['milestone', 'M2'],
  ['epic', 'E1'], ['epic', 'E2'], ['epic', 'E3'], ['epic', 'E4'], ['issue', 'I1'], ['issue', 'I2'], ['issue', 'I3'], ['issue', 'I4']];

describe('access (YG-138 scope semantics)', () => {
  beforeAll(async () => {
    S = (await createSpace({ id: A }, 'access S')).id;
    T = (await createSpace({ id: A }, 'access T')).id;
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, 'b@example.test', 'viewer', 'selected')", [S, B]);
    // Planning: 게임(G1) › P1(M1) › E1 › I1, P2(M2) › E2 › I2, G1 unplaced E3 › I3; 공부(G2) › E4 › I4.
    id.G1 = (await createGoal(S, '게임')).id; id.G2 = (await createGoal(S, '공부')).id;
    id.P1 = (await createProject(S, id.G1, 'P1')).id; id.P2 = (await createProject(S, id.G1, 'P2')).id;
    id.M1 = (await createMilestone(S, id.P1, 'M1')).id; id.M2 = (await createMilestone(S, id.P2, 'M2')).id;
    id.E1 = (await createEpic(S, null, 'E1', { milestoneId: id.M1 })).id; id.E2 = (await createEpic(S, null, 'E2', { projectId: id.P2 })).id;
    id.E3 = (await createEpic(S, id.G1, 'E3')).id; id.E4 = (await createEpic(S, id.G2, 'E4')).id;
    for (const [issue, epic] of [['I1', 'E1'], ['I2', 'E2'], ['I3', 'E3'], ['I4', 'E4']]) id[issue] = (await createIssue(S, id[epic]!, issue, 'p3', null, null)).id;
    // Documents: D1 › D2 › D3 (file F3), D1 hosts database DB1 with row page R1; outside: X › X1. Same titles in T.
    id.D1 = (await createDocument(S, '문서', '', null)).id; id.D2 = (await createDocument(S, 'D2', '', id.D1)).id; id.D3 = (await createDocument(S, 'D3', '', id.D2)).id;
    id.X = (await createDocument(S, '문서', '', null)).id; id.X1 = (await createDocument(S, 'X1', '', id.X)).id;
    id.DB1 = (await createDatabase(S, id.D1, 'DB1')).id; id.R1 = (await createRow(S, id.DB1, { title: 'R1' })).id;
    id.F3 = crypto.randomUUID();
    await pool.query("INSERT INTO document_files (id, owner_id, document_id, path, mime, size) VALUES ($1, $2, $3, $4, 'text/plain', 1)", [id.F3, S, id.D3, `test/${id.F3}`]);
    // Links across the boundary are not followed.
    await linkIssue(S, id.X, id.I1); await linkIssue(S, id.D2, id.I4);
    id.TG = (await createGoal(T, '게임')).id; id.TD = (await createDocument(T, '문서', '', null)).id;
    id.TE = (await createEpic(T, id.TG, 'E1')).id; id.TI = (await createIssue(T, id.TE, 'I1', 'p3', null, null)).id;
  });

  it('selected with no grants reads nothing; owner and scope all read the whole space and nothing of another', async () => {
    await grant();
    expect(await issueKeys(ctx())).toEqual([]);
    expect(await docKeys(ctx())).toEqual([]);
    expect(await readable(ctx(), planning)).toEqual([]);
    for (const c of [ctx('owner', 'all'), ctx('viewer', 'all'), ctx('editor', 'all')]) {
      expect(await readableIssueFilter(c)).toBeUndefined();
      expect(await readableDocumentIds(c)).toBe('all');
      expect(await readable(c, planning)).toEqual(planning.map(([, key]) => key));
      expect(await readable(c, [['document', 'D3'], ['database', 'DB1'], ['file', 'F3'], ['document', 'R1']])).toEqual(['D3', 'DB1', 'F3', 'R1']);
      // Another space's ids, whatever their titles: never.
      expect(await readable(c, [['goal', 'TG'], ['epic', 'TE'], ['issue', 'TI'], ['document', 'TD']])).toEqual([]);
    }
    expect(await canRead(ctx('owner', 'all'), { type: 'document', id: 'not-a-uuid' })).toBe(false);
    expect(await canRead(ctx('owner', 'all'), { type: 'constructor' as Subject['type'], id: id.G1! })).toBe(false);
    expect(await canRead(ctx('owner', 'all'), { type: 'goal', id: crypto.randomUUID() })).toBe(false);
  });

  it('goal: everything under it, present and future', async () => {
    await grant(['goal', 'G1']);
    expect(await readable(ctx(), planning)).toEqual(['G1', 'P1', 'P2', 'M1', 'M2', 'E1', 'E2', 'E3', 'I1', 'I2', 'I3']);
    expect(await issueKeys(ctx())).toEqual(['I1', 'I2', 'I3']);
    const later = await createProject(S, id.G1!, 'later'); const epic = await createEpic(S, null, 'later epic', { projectId: later.id });
    const issue = await createIssue(S, epic.id, 'later issue', 'p3', null, null);
    expect(await canRead(ctx(), { type: 'project', id: later.id })).toBe(true);
    expect(await canRead(ctx(), { type: 'issue', id: issue.id })).toBe(true);
    expect(await docKeys(ctx())).toEqual([]); // I1 links X: not followed
  });

  it('project: the project, its milestones, epics and issues; the goal is title-only; moving an epic out removes it', async () => {
    await grant(['project', 'P1']);
    expect(await readable(ctx(), planning)).toEqual(['P1', 'M1', 'E1', 'I1']);
    expect(await issueKeys(ctx())).toEqual(['I1']);
    const milestone = await createMilestone(S, id.P1!, 'later'); const epic = await createEpic(S, null, 'later', { projectId: id.P1 });
    expect(await canRead(ctx(), { type: 'milestone', id: milestone.id })).toBe(true);
    expect(await canRead(ctx(), { type: 'epic', id: epic.id })).toBe(true);
    await updateEpic(S, id.E1!, { projectId: id.P2 });
    expect(await issueKeys(ctx())).toEqual([]);
    expect(await canRead(ctx(), subject('issue', 'I1'))).toBe(false);
    await updateEpic(S, id.E1!, { milestoneId: id.M1 });
    expect(await issueKeys(ctx())).toEqual(['I1']);
  });

  it('epic: the epic and its issues only; goal, project and milestone are title-only', async () => {
    await grant(['epic', 'E1']);
    expect(await readable(ctx(), planning)).toEqual(['E1', 'I1']);
    expect(await issueKeys(ctx())).toEqual(['I1']);
    const issue = await createIssue(S, id.E1!, 'later', 'p3', null, null);
    expect(await canRead(ctx(), { type: 'issue', id: issue.id })).toBe(true);
    await pool.query('DELETE FROM issues WHERE id = $1', [issue.id]);
  });

  it('grants combine as a union; same titles elsewhere stay out; ids are case-insensitive', async () => {
    await grant(['epic', 'E4'], ['project', 'P1'], ['epic', 'E1']);
    expect(await issueKeys(ctx())).toEqual(['I1', 'I4']);
    expect(await canRead(ctx(), { type: 'issue', id: id.I1!.toUpperCase() })).toBe(true); // a uuid in any case is the same id
    await grant(['project', 'P1']);
    expect(await issueKeys(ctx())).toEqual(['I1']); // E1 still in through P1
    // A grant row naming another space's ids (never written by the API) opens nothing there.
    await grant(['goal', 'TG'], ['epic', 'TE'], ['document', 'TD']);
    expect(await issueKeys(ctx())).toEqual([]);
    expect(await docKeys(ctx())).toEqual([]);
    expect(await readable(ctx(), [['goal', 'TG'], ['epic', 'TE'], ['issue', 'TI'], ['document', 'TD']])).toEqual([]);
    // Even a row in S that points at T's epic (no composite FK stops it) is not opened through T's grants.
    const forged = crypto.randomUUID();
    await pool.query("INSERT INTO issues (id, owner_id, epic_id, title) VALUES ($1, $2, $3, 'forged')", [forged, S, id.TE]);
    expect(await canRead(ctx(), { type: 'issue', id: forged })).toBe(false);
    expect(await issueKeys(ctx())).toEqual([]);
    await pool.query('DELETE FROM issues WHERE id = $1', [forged]);
  });

  it('document: the page and everything below (rows, databases, files); links are not followed', async () => {
    await grant(['document', 'D1']);
    expect(await docKeys(ctx())).toEqual(['D1', 'D2', 'D3', 'R1']);
    expect(await readable(ctx(), [['document', 'D1'], ['document', 'D3'], ['document', 'R1'], ['database', 'DB1'], ['file', 'F3'], ['document', 'X'], ['document', 'X1'], ['document', 'TD']]))
      .toEqual(['D1', 'D3', 'R1', 'DB1', 'F3']);
    expect(await issueKeys(ctx())).toEqual([]); // D2 links I4: not followed
    const later = await createDocument(S, 'later', '', id.D3);
    expect(await canRead(ctx(), { type: 'document', id: later.id })).toBe(true);
    await grant(['document', 'D2']);
    expect(await docKeys(ctx())).toEqual(['D2', 'D3', later.id].sort());
    expect(await readable(ctx(), [['document', 'D1'], ['database', 'DB1'], ['document', 'R1'], ['file', 'F3']])).toEqual(['F3']);
  });

  it('moves re-decide at once: out of the tree and back, with its file', async () => {
    await grant(['document', 'D1']);
    await moveDocument(S, id.D3!, id.X!, 0);
    expect(await readable(ctx(), [['document', 'D3'], ['file', 'F3']])).toEqual([]);
    expect((await docKeys(ctx()) as string[]).includes('D3')).toBe(false);
    await moveDocument(S, id.X1!, id.D2!, 0); // an outside page moved in is now in
    expect(await canRead(ctx(), subject('document', 'X1'))).toBe(true);
    await moveDocument(S, id.D3!, id.D2!, 0); await moveDocument(S, id.X1!, id.X!, 0);
    expect(await readable(ctx(), [['document', 'D3'], ['file', 'F3'], ['document', 'X1']])).toEqual(['D3', 'F3']);
  });

  it('trash keeps scope; a restore that lands at the top level leaves it', async () => {
    await grant(['document', 'D1']);
    await archiveDocument(S, id.D2!);
    // The trashed pages stay; D3's file does not while D3 is in the trash (v1.3).
    expect(await readable(ctx(), [['document', 'D2'], ['document', 'D3'], ['file', 'F3']])).toEqual(['D2', 'D3']);
    await archiveDocument(S, id.D1!);
    await restoreDocument(S, id.D2!); // parent still in the trash: D2 comes back at the top level, outside D1
    const { rows } = await pool.query('SELECT parent_id FROM documents WHERE id = $1', [id.D2]);
    expect(rows[0].parent_id).toBeNull();
    expect(await readable(ctx(), [['document', 'D1'], ['document', 'D2'], ['document', 'D3'], ['file', 'F3']])).toEqual(['D1']);
    await restoreDocument(S, id.D1!); await moveDocument(S, id.D2!, id.D1!, 0);
    expect(await readable(ctx(), [['document', 'D2'], ['document', 'D3'], ['file', 'F3']])).toEqual(['D2', 'D3', 'F3']);
  });

  it('trash: a trashed host takes its database, rows and files out of scope; restore brings them back', async () => {
    await grant(['document', 'D1']);
    const host = await createDocument(S, 'host', '', id.D2!);
    const database = await createDatabase(S, host.id, 'trash db');
    const row = await createRow(S, database.id, { title: 'trash row' });
    const file = crypto.randomUUID();
    await pool.query("INSERT INTO document_files (id, owner_id, document_id, path, mime, size) VALUES ($1, $2, $3, $4, 'text/plain', 1)", [file, S, host.id, `test/${file}`]);
    const hanging = (): Subject[] => [{ type: 'database', id: database.id }, { type: 'document', id: row.id }, { type: 'file', id: file }];
    const reads = async () => Promise.all(hanging().map((s) => canRead(ctx(), s)));
    expect(await reads()).toEqual([true, true, true]);
    expect((await readableDocumentIds(ctx()) as Set<string>).has(row.id)).toBe(true);
    await archiveDocument(S, host.id);
    expect(await reads()).toEqual([false, false, false]);
    expect(await canRead(ctx(), { type: 'document', id: host.id })).toBe(true); // the trashed page itself stays (trash view)
    expect((await readableDocumentIds(ctx()) as Set<string>).has(row.id)).toBe(false);
    expect(await canRead(ctx('owner', 'all'), hanging()[0]!)).toBe(true); // the owner still reaches it
    // v1.4: scope all is the whole space, trash included.
    expect(await Promise.all(hanging().map((s) => canRead(ctx('editor', 'all'), s)))).toEqual([true, true, true]);
    expect(await canWrite(ctx('editor', 'all'), hanging()[0]!)).toBe(true);
    expect(await canWrite(ctx('viewer', 'all'), hanging()[0]!)).toBe(false);
    await restoreDocument(S, host.id);
    expect(await reads()).toEqual([true, true, true]);
    expect((await readableDocumentIds(ctx()) as Set<string>).has(row.id)).toBe(true);
  });

  it('depth: a page MAX_DOCUMENT_DEPTH below its grant is in, one deeper is out, the same both ways', async () => {
    const root = await createDocument(S, 'deep root', '', null);
    let parent = root.id; const chain: string[] = [];
    for (let depth = 1; depth <= MAX_DOCUMENT_DEPTH + 1; depth++) { parent = (await createDocument(S, `deep ${depth}`, '', parent)).id; chain.push(parent); }
    await pool.query('DELETE FROM space_grants WHERE space_id = $1 AND user_id = $2', [S, B]);
    await pool.query("INSERT INTO space_grants (space_id, user_id, subject_type, subject_id) VALUES ($1, $2, 'document', $3)", [S, B, root.id]);
    const ids = await readableDocumentIds(ctx()) as Set<string>;
    expect(ids.has(chain[MAX_DOCUMENT_DEPTH - 1]!)).toBe(true);
    expect(ids.has(chain[MAX_DOCUMENT_DEPTH]!)).toBe(false);
    expect(await canRead(ctx(), { type: 'document', id: chain[MAX_DOCUMENT_DEPTH - 1]! })).toBe(true);
    expect(await canRead(ctx(), { type: 'document', id: chain[MAX_DOCUMENT_DEPTH]! })).toBe(false);
    expect(ids.size).toBe(MAX_DOCUMENT_DEPTH + 1);
  });

  it('roles: viewer never writes; editor writes and creates inside scope only; top level needs the whole space', async () => {
    await grant(['project', 'P1'], ['document', 'D1']);
    for (const s of [subject('issue', 'I1'), subject('project', 'P1'), subject('document', 'D3'), subject('database', 'DB1')]) {
      expect(await canRead(ctx('viewer'), s)).toBe(true);
      expect(await canWrite(ctx('viewer'), s)).toBe(false);
      expect(await canCreateUnder(ctx('viewer'), s)).toBe(false);
      expect(await canWrite(ctx('editor'), s)).toBe(true);
      expect(await canCreateUnder(ctx('editor'), s)).toBe(true);
    }
    // Title-only ancestor, outside, another space, top level: no.
    for (const s of [subject('goal', 'G1'), subject('epic', 'E3'), subject('document', 'X'), subject('goal', 'TG'), subject('document', 'TD')]) {
      expect(await canWrite(ctx('editor'), s)).toBe(false);
      expect(await canCreateUnder(ctx('editor'), s)).toBe(false);
    }
    expect(await canCreateUnder(ctx('editor'), null)).toBe(false);
    expect(await canCreateUnder(ctx('editor', 'all'), null)).toBe(true);
    expect(await canCreateUnder(ctx('viewer', 'all'), null)).toBe(false);
    expect(await canWrite(ctx('viewer', 'all'), subject('document', 'D1'))).toBe(false);
    expect(await canWrite(ctx('owner', 'all'), subject('document', 'X'))).toBe(true);
    expect(await canCreateUnder(ctx('owner', 'all'), null)).toBe(true);
    expect(await canWrite(ctx('owner', 'all'), subject('document', 'TD'))).toBe(false);
  });

  it('validGrantTargets keeps live targets of this space only, by id', async () => {
    const trashed = await createDocument(S, 'trashed', '', null); await archiveDocument(S, trashed.id);
    const input = [{ type: 'goal', id: id.G1! }, { type: 'goal', id: id.TG! }, { type: 'project', id: id.G1! }, { type: 'epic', id: id.E1!.toUpperCase() },
      { type: 'document', id: trashed.id }, { type: 'document', id: id.D1! }, { type: 'goal', id: id.G1! }, { type: 'goal', id: '게임' }, { type: 'issue', id: id.I1! }] as never[];
    expect(await validGrantTargets(S, input)).toEqual([{ type: 'goal', id: id.G1 }, { type: 'epic', id: id.E1 }, { type: 'document', id: id.D1 }]);
  });
});

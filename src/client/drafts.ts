import { spaceId } from './space.js';

// YG-139 (contract §8): an edit stays in this browser, per user, space and item, until the server has it. A save
// refused with 401 (signed out: every tab closes its editors), 403 or 404 (access gone) leaves it here; opening the same
// item again after signing back in or regaining access offers it back. Signing in as someone else discards it.
// ponytail: written on every edit (pages up to 100 KB); debounce here if typing in long pages ever lags.
export type Draft = { user: string; space: string | null; key: string; changes: Record<string, unknown>; at: string };
const STORE = 'yggdrasil.drafts';
let user = '';

function all(): Draft[] { try { return JSON.parse(localStorage.getItem(STORE) ?? '[]') as Draft[]; } catch { return []; } }
function write(list: Draft[]) { try { if (list.length) localStorage.setItem(STORE, JSON.stringify(list)); else localStorage.removeItem(STORE); } catch { /* without storage only the screen keeps it */ } }
const mine = (draft: Draft, key: string) => draft.user === user && draft.space === spaceId && draft.key === key;

/** The signed-in user (their email): another user's drafts are discarded. Signed out ('') is nobody, not someone
 * else: a 401 or a revoked last membership keeps every draft for its user's next sign-in. */
export function setDraftUser(value: string) {
  user = value;
  if (!value) return;
  const list = all();
  if (list.some((draft) => draft.user !== value)) write(list.filter((draft) => draft.user === value));
}
export function keepDraft(key: string, changes: Record<string, unknown>) {
  const list = all();
  const old = list.find((draft) => mine(draft, key));
  write([...list.filter((draft) => !mine(draft, key)), { user, space: spaceId, key, changes: { ...old?.changes, ...changes }, at: new Date().toISOString() }]);
}
export function draftFor(key: string): Draft | null { return all().find((draft) => mine(draft, key)) ?? null; }
/**
 * After a save: drops only the fields whose kept value is what that save sent. Tabs share the store, so a field another
 * tab changed since (newer, unsaved) stays. Without `saved` (the user's 버리기) the whole draft goes.
 */
export function dropDraft(key: string, saved?: Record<string, unknown>) {
  const list = all();
  const draft = list.find((item) => mine(item, key));
  if (!draft) return;
  const rest = saved ? Object.fromEntries(Object.entries(draft.changes).filter(([field, value]) => !(field in saved) || JSON.stringify(saved[field]) !== JSON.stringify(value))) : {};
  write(Object.keys(rest).length ? list.map((item) => item === draft ? { ...draft, changes: rest } : item) : list.filter((item) => item !== draft));
}
/** The kept fields that differ from what is shown now; null when there are none. */
export function draftDiffering(key: string, current: Record<string, unknown>): Draft | null {
  const draft = draftFor(key);
  return draft && Object.entries(draft.changes).some(([field, value]) => JSON.stringify(current[field]) !== JSON.stringify(value)) ? draft : null;
}

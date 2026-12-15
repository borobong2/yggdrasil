import { useEffect, useMemo, useState } from 'react';
import { Link2, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { Document, PlanningGoal } from '../contracts/items.js';
import { Checkbox } from './ui/Checkbox.js';

// YG-138: the space owner picks, per member with scope 'selected', which goals (영역), projects, epics and page trees
// that member sees. Saved by stable id; the preview comes from the server, with the same rules the server enforces.
type GrantType = 'goal' | 'project' | 'epic' | 'document';
type Grant = { type: GrantType; id: string };
type Member = { userId: string; email: string; role: 'owner' | 'editor' | 'viewer'; scope: 'all' | 'selected' };
type Item = { id: string; title: string };
type Listed = { count: number; items: Item[] };
type Preview = {
  subjects: (Grant & { title: string | null; path: string[] })[];
  included: Record<'goals' | 'projects' | 'milestones' | 'epics' | 'issues' | 'documents', Listed> & { rows: number; databases: number; files: number };
  publicLinks: Item[];
  excludedLinks: Listed;
};
/** A candidate row: `under` is the chain of candidate keys above it (a selected one covers this row). */
type Candidate = Grant & { title: string; depth: number; under: string[] };

const key = (grant: Grant) => `${grant.type}:${grant.id}`;
const TYPE_LABEL: Record<GrantType, string> = { goal: '영역', project: '프로젝트', epic: '에픽', document: '문서' };
const ROLE_LABEL = { owner: '소유자', editor: '편집', viewer: '보기' } as const;

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `요청 실패 (${response.status})`);
  return body as T;
}

/** `revision` changes when members change elsewhere (role, scope, revocation): the list reloads. `onSaved`: a member's
 *  grants were saved (the member list shows their count). */
export function SpaceScopes({ token, revision = 0, onSaved }: { token: string; revision?: number; onSaved?: () => void }) {
  const headers = useMemo((): Record<string, string> => token ? { authorization: `Bearer ${token}` } : {}, [token]);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    getJson<Member[]>('/api/spaces/current/members', { headers })
      .then((list) => {
        const others = list.filter((member) => member.role !== 'owner');
        setMembers(others);
        // A member who left scope 'selected' (or the space) closes their editor; it reopens fresh from the server.
        setOpen((current) => others.some((member) => member.userId === current && member.scope === 'selected') ? current : null);
      })
      .catch(() => setError('멤버 목록을 불러오지 못했습니다.'));
  }, [headers, revision]);

  return <section aria-label="멤버별 공개 범위" className="card p-4">
    <h2 className="flex items-center gap-2 text-lg font-semibold"><ShieldCheck className="size-4" />멤버별 공개 범위</h2>
    <p className="text-sm text-muted">'지정 항목만' 멤버가 볼 영역·프로젝트·에픽·문서 트리를 고릅니다. 같은 이름이어도 고른 항목만 열립니다.</p>
    {error && <p role="alert" className="alert mt-3">{error}</p>}
    {!members && !error && <p role="status" className="mt-3 text-sm text-faint">불러오는 중…</p>}
    {members?.length === 0 && <p className="mt-3 text-sm text-faint">초대된 멤버가 없습니다.</p>}
    <ul className="mt-3 space-y-2">
      {members?.map((member) => <li key={member.userId} className="rounded-md border border-line p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={member.email}>{member.email || member.userId}</span>
          <span className="badge">{ROLE_LABEL[member.role]}</span>
          {member.scope === 'all'
            ? <span className="badge">공간 전체</span>
            : <button type="button" className="btn" aria-expanded={open === member.userId} onClick={() => setOpen(open === member.userId ? null : member.userId)}>
              {open === member.userId ? '닫기' : '범위 편집'}</button>}
        </div>
        {member.scope === 'all' && <p className="mt-1 text-xs text-faint">이 공간의 모든 자료를 봅니다. 지정 항목만 보이게 하려면 멤버 설정에서 범위를 '지정 항목만'으로 바꾸세요.</p>}
        {open === member.userId && member.scope === 'selected' && <ScopeEditor key={member.userId} member={member} headers={headers} onSaved={onSaved} />}
      </li>)}
    </ul>
  </section>;
}

function ScopeEditor({ member, headers, onSaved }: { member: Member; headers: Record<string, string>; onSaved?: () => void }) {
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [saved, setSaved] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([
      getJson<{ grants: Grant[]; preview: Preview }>(`/api/space-grants/${member.userId}`, { headers }),
      getJson<PlanningGoal[]>('/api/planning/tree', { headers }),
      getJson<Document[]>('/api/documents', { headers })
    ]).then(([current, goals, documents]) => {
      setCandidates([...planningCandidates(goals), ...documentCandidates(documents)]);
      const keys = current.grants.map(key);
      setSaved(keys); setSelected(keys); setPreview(current.preview);
    }).catch(() => setError('범위를 불러오지 못했습니다.'));
  }, [member.userId, headers]);

  const chosen = useMemo(() => new Set(selected ?? []), [selected]);
  const dirty = selected !== null && (selected.length !== saved.length || selected.some((item) => !saved.includes(item)));

  useEffect(() => {
    if (!selected || !dirty) return;
    const controller = new AbortController();
    const subjects = selected.join(',');
    getJson<Preview>(`/api/space-grants/preview?subjects=${encodeURIComponent(subjects)}`, { headers, signal: controller.signal })
      .then(setPreview).catch((reason) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '미리보기를 불러오지 못했습니다.'); });
    return () => controller.abort();
  }, [selected, dirty, headers]);

  function toggle(candidate: Candidate) {
    const id = key(candidate);
    setStatus(''); setError('');
    // Selecting a group drops the rows it now covers: the saved list stays the smallest set of stable ids.
    setSelected((current) => (current ?? []).includes(id) ? (current ?? []).filter((item) => item !== id)
      : [...(current ?? []).filter((item) => !candidates?.find((row) => key(row) === item)?.under.includes(id)), id]);
  }

  async function save() {
    setError(''); setStatus('');
    try {
      const grants = (selected ?? []).map((item) => { const [type, id] = item.split(':'); return { type, id }; });
      const result = await getJson<{ grants: Grant[]; preview: Preview }>(`/api/space-grants/${member.userId}`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ grants }) });
      const keys = result.grants.map(key);
      setSaved(keys); setSelected(keys); setPreview(result.preview); setStatus('저장했습니다.');
      onSaved?.();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '저장하지 못했습니다.'); }
  }

  if (error && !candidates) return <p role="alert" className="alert mt-3">{error}</p>;
  if (!candidates || !selected) return <p role="status" className="mt-3 text-sm text-faint">범위를 불러오는 중…</p>;
  const groups: [string, Candidate[]][] = [['영역 · 프로젝트 · 에픽', candidates.filter((row) => row.type !== 'document')], ['문서', candidates.filter((row) => row.type === 'document')]];

  return <div className="mt-3 space-y-3">
    {groups.map(([label, rows]) => <fieldset key={label} className="min-w-0">
      <legend className="label">{label}</legend>
      {rows.length === 0 ? <p className="text-sm text-faint">항목이 없습니다.</p>
        : <ul className="max-h-72 overflow-y-auto rounded-md border border-line py-1">
          {rows.map((row) => {
            const covered = row.under.some((above) => chosen.has(above));
            const checked = covered || chosen.has(key(row));
            const inputId = `scope-${member.userId}-${key(row)}`;
            return <li key={key(row)} className="flex min-h-9 items-center gap-2 px-2" style={{ paddingLeft: 8 + Math.min(row.depth, 6) * 16 }}>
              <Checkbox id={inputId} checked={checked} disabled={covered} onCheckedChange={() => toggle(row)} />
              <label htmlFor={inputId} title={`${TYPE_LABEL[row.type]} · ${row.id}`} className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                <span className="badge shrink-0">{TYPE_LABEL[row.type]}</span>
                <span className="truncate">{row.title || '제목 없음'}</span>
                {covered && <span className="shrink-0 text-xs text-faint">상위 선택에 포함</span>}
              </label>
            </li>;
          })}
        </ul>}
    </fieldset>)}
    {preview && <PreviewPanel preview={preview} count={selected.length} />}
    {error && <p role="alert" className="alert">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="btn btn-primary" disabled={!dirty} onClick={() => void save()}>범위 저장</button>
      {dirty && <button type="button" className="btn btn-ghost" onClick={() => { setSelected(saved); setStatus(''); setError(''); }}>되돌리기</button>}
      {dirty ? <span className="text-xs text-faint">저장하지 않은 변경이 있습니다.</span> : status && <span role="status" className="text-xs text-muted">{status}</span>}
    </div>
  </div>;
}

function PreviewPanel({ preview, count }: { preview: Preview; count: number }) {
  const { included } = preview;
  const lists: [string, Listed][] = [['영역', included.goals], ['프로젝트', included.projects], ['마일스톤', included.milestones], ['에픽', included.epics], ['이슈', included.issues], ['문서', included.documents]];
  return <section aria-label="공개 범위 미리보기" className="space-y-2 rounded-md bg-sunken p-3 text-sm">
    <h3 className="font-medium">이 멤버에게 보이는 자료</h3>
    {count === 0 ? <p className="text-muted">선택한 항목이 없어 아무것도 보이지 않습니다.</p> : <>
      <ul aria-label="선택한 항목" className="flex flex-wrap gap-1">
        {preview.subjects.map((subject) => <li key={key(subject)} className="badge max-w-full" title={subject.id}>
          <span className="truncate">{TYPE_LABEL[subject.type]} · {[...subject.path, subject.title ?? '삭제된 항목'].join(' › ')}</span></li>)}
      </ul>
      <p className="text-muted">현재 {lists.map(([label, list]) => `${label} ${list.count}`).join(' · ')}
        {included.rows + included.databases + included.files > 0 && ` (DB ${included.databases} · 행 ${included.rows} · 첨부 ${included.files})`}</p>
      {lists.filter(([, list]) => list.count > 0).map(([label, list]) => <details key={label}>
        <summary className="cursor-pointer">{label} {list.count}개</summary>
        <ul className="mt-1 list-disc pl-5 text-muted">
          {list.items.map((item) => <li key={item.id} className="break-words">{item.title || '제목 없음'}</li>)}
          {list.count > list.items.length && <li>외 {list.count - list.items.length}개</li>}
        </ul>
      </details>)}
      <p className="text-muted">선택한 영역·프로젝트·에픽·문서 아래에 <strong className="text-ink">이후 새로 생기는 하위 항목도 자동으로 포함</strong>됩니다. 상위 영역·프로젝트는 경로 제목만 보입니다.</p>
    </>}
    {preview.excludedLinks.count > 0 && <div>
      <p className="flex items-center gap-1 font-medium"><Link2 className="size-3.5" />연결만 된 자료는 따라가지 않음 ({preview.excludedLinks.count})</p>
      <p className="text-muted">이슈↔문서 링크로 연결됐지만 범위 밖이라 이 멤버에게 보이지 않습니다: {preview.excludedLinks.items.map((item) => item.title || '제목 없음').join(', ')}
        {preview.excludedLinks.count > preview.excludedLinks.items.length && ` 외 ${preview.excludedLinks.count - preview.excludedLinks.items.length}개`}</p>
    </div>}
    {preview.publicLinks.length > 0 && <div role="note" className="rounded-md border border-warn/40 bg-warn-soft p-2">
      <p className="flex items-center gap-1 font-medium"><TriangleAlert className="size-3.5 text-warn" />범위와 별개로 공개 링크로 노출 중 ({preview.publicLinks.length})</p>
      <p className="text-muted">{preview.publicLinks.map((item) => item.title || '제목 없음').join(', ')} — 링크가 있는 누구나 볼 수 있습니다. 범위 저장은 기존 공개 링크를 바꾸지 않습니다.</p>
    </div>}
  </section>;
}

function planningCandidates(goals: PlanningGoal[]): Candidate[] {
  const rows: Candidate[] = [];
  for (const goal of goals) {
    const g = key({ type: 'goal', id: goal.id });
    rows.push({ type: 'goal', id: goal.id, title: goal.title, depth: 0, under: [] });
    for (const project of goal.projects) {
      const p = key({ type: 'project', id: project.id });
      rows.push({ type: 'project', id: project.id, title: project.title, depth: 1, under: [g] });
      for (const epic of [...project.milestones.flatMap((milestone) => milestone.epics), ...project.epics]) rows.push({ type: 'epic', id: epic.id, title: epic.title, depth: 2, under: [g, p] });
    }
    for (const epic of goal.epics) rows.push({ type: 'epic', id: epic.id, title: epic.title, depth: 1, under: [g] });
  }
  return rows;
}

/** Live pages in tree order; database row pages are left out (they come with their host page). */
function documentCandidates(documents: Document[]): Candidate[] {
  const pages = documents.filter((doc) => !doc.databaseId && !doc.archivedAt);
  const ids = new Set(pages.map((doc) => doc.id));
  const children = new Map<string | null, Document[]>();
  for (const doc of pages) {
    const parent = doc.parentId && ids.has(doc.parentId) ? doc.parentId : null;
    children.set(parent, [...children.get(parent) ?? [], doc]);
  }
  const rows: Candidate[] = [];
  const walk = (parent: string | null, under: string[]) => {
    for (const doc of (children.get(parent) ?? []).sort((a, b) => a.position - b.position)) {
      rows.push({ type: 'document', id: doc.id, title: doc.title, depth: under.length, under });
      walk(doc.id, [...under, key({ type: 'document', id: doc.id })]);
    }
  };
  walk(null, []);
  return rows;
}

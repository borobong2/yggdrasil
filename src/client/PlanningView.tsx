import { FormEvent, useEffect, useState } from 'react';
import type { Issue, PlanningEpic, PlanningGoal, PlanningMilestone } from '../contracts/items.js';
import { Plus } from 'lucide-react';
import { PlanningTree, shortDay, type PlanningItem } from './PlanningTree.js';
import { formatDue, HoldBadge, PriorityBadge, ProgressBar, statusLabels } from './format.js';
import { TodoDates } from './TodoDates.js';
import { appHash, isViewer } from './space.js';

// `#issue-<id>` (and goal/project/milestone/epic) opens that item, e.g. from a page's linked todos.
const hashed = () => appHash().match(/^#(?:goal|project|milestone|epic|issue)-([0-9a-f-]{36})$/)?.[1];
import { GitHubChips } from './GitHubChips.js';

type Kind = 'goal' | 'project' | 'milestone' | 'epic' | 'issue';
const kindLabels: Record<Kind, string> = { goal: '목표', project: '프로젝트', milestone: '마일스톤', epic: '에픽', issue: '이슈' };
const paths: Record<Kind, string> = { goal: '/api/goals', project: '/api/projects', milestone: '/api/milestones', epic: '/api/epics', issue: '/api/issues' };
/** One tree node with its kind and the titles above it (goal › project › milestone), for labels that tell same-name epics apart. */
type Node = { kind: Kind; item: PlanningItem; path: string[] };

function index(goals: PlanningGoal[]): Node[] {
  const nodes: Node[] = [];
  const epics = (list: PlanningEpic[], path: string[]) => list.forEach((epic) => { nodes.push({ kind: 'epic', item: epic, path }); epic.issues.forEach((issue) => nodes.push({ kind: 'issue', item: issue, path: [...path, epic.title] })); });
  for (const goal of goals) {
    nodes.push({ kind: 'goal', item: goal, path: [] });
    for (const project of goal.projects) {
      nodes.push({ kind: 'project', item: project, path: [goal.title] });
      for (const milestone of project.milestones) { nodes.push({ kind: 'milestone', item: milestone, path: [goal.title, project.title] }); epics(milestone.epics, [goal.title, project.title, milestone.title]); }
      epics(project.epics, [goal.title, project.title]);
    }
    epics(goal.epics, [goal.title]);
  }
  return nodes;
}
const label = (node: Node) => [...node.path, node.item.title].join(' › ');

export function PlanningView({ token }: { token: string }) {
  const [goals, setGoals] = useState<PlanningGoal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | undefined>(hashed);
  useEffect(() => {
    const onHash = () => { const id = hashed(); if (id) setSelectedId(id); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

  async function load(current = () => true) {
    if (current()) { setLoading(true); setError(''); }
    try {
      const response = await fetch('/api/planning/tree', { headers });
      if (response.ok) { const tree = await response.json(); if (current()) setGoals(tree); }
      else if (current()) setError('기획을 불러오지 못했습니다.');
    } catch { if (current()) setError('기획을 불러오지 못했습니다.'); }
    if (current()) setLoading(false);
  }

  useEffect(() => { let current = true; void load(() => current); return () => { current = false; }; }, [token]);

  const nodes = index(goals);
  const of = (kind: Kind) => nodes.filter((node) => node.kind === kind);
  const selected = nodes.find((node) => node.item.id === selectedId);
  const [kind, setKind] = useState<Kind>('goal');
  // YG-36: the 티켓 키 toggle follows the chosen epic's default prefix; turning it off sends prefix: null (no key).
  const [ticket, setTicket] = useState({ on: false, prefix: '' });
  const pickEpic = (id: string) => { const prefix = (of('epic').find((node) => node.item.id === id)?.item as PlanningEpic | undefined)?.keyPrefix ?? ''; setTicket({ on: Boolean(prefix), prefix }); };

  async function send(path: string, method: 'POST' | 'PATCH', body: object, failure: string) {
    try {
      const response = await fetch(path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) { setError(failure); return false; }
      await load();
      return true;
    } catch { setError(failure); return false; }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget; // currentTarget is null after the await below
    const form = new FormData(element);
    const title = String(form.get('title'));
    const parent = String(form.get('parentId') ?? '');
    const body = kind === 'goal' ? { title }
      : kind === 'project' ? { title, goalId: parent }
      : kind === 'milestone' ? { title, projectId: parent, targetDate: String(form.get('targetDate') || '') || null }
      // YG-112: an epic goes into a goal (미배정), a project or a milestone; the option value is '<kind>:<id>'.
      : kind === 'epic' ? (([parentKind, id]) => ({ title, [`${parentKind}Id`]: id }))(parent.split(':'))
      : { title, epicId: parent, prefix: ticket.on ? ticket.prefix.trim() : null };
    if (!await send(paths[kind], 'POST', body, '기획 항목을 만들지 못했습니다.')) return;
    element.reset(); setTicket({ on: false, prefix: '' });
  }

  const updateStatus = (id: string, status: 'backlog' | 'todo' | 'doing' | 'done') => void send(`/api/issues/${id}`, 'PATCH', { status }, '이슈 상태를 바꾸지 못했습니다.');
  const parents = kind === 'project' ? of('goal') : kind === 'milestone' ? of('project') : kind === 'issue' ? of('epic') : [];
  return <section aria-label="기획" className="space-y-4">
    <form onSubmit={create} hidden={isViewer()} className="card flex flex-col gap-2 p-3 sm:flex-row sm:flex-wrap sm:items-end">
      <label className="sm:w-28"><span className="label">유형</span><select name="kind" className="field" value={kind} onChange={(event) => { setKind(event.target.value as Kind); setTicket({ on: false, prefix: '' }); }}>{(Object.keys(kindLabels) as Kind[]).map((value) => <option key={value} value={value}>{kindLabels[value]}</option>)}</select></label>
      <label className="min-w-0 flex-1"><span className="label">제목</span><input name="title" className="field" required maxLength={200} placeholder={`새 ${kindLabels[kind]} 제목`} /></label>
      {kind !== 'goal' && <label className="min-w-0 sm:w-64"><span className="label">상위 항목</span><select key={kind} name="parentId" className="field" required onChange={(event) => { if (kind === 'issue') pickEpic(event.target.value); }}>
        <option value="">{kind === 'epic' ? '목표·프로젝트·마일스톤 선택' : `${kindLabels[kind === 'project' ? 'goal' : kind === 'milestone' ? 'project' : 'epic']} 선택`}</option>
        {kind === 'epic'
          ? [...of('goal'), ...of('project'), ...of('milestone')].map((node) => <option key={node.item.id} value={`${node.kind}:${node.item.id}`}>{label(node)}{node.kind === 'goal' ? ' (미배정)' : ''}</option>)
          : parents.map((node) => <option key={node.item.id} value={node.item.id}>{label(node)}</option>)}
      </select></label>}
      {kind === 'milestone' && <label className="sm:w-40"><span className="label">목표일</span><input name="targetDate" type="date" className="field" /></label>}
      {kind === 'issue' && <div className="sm:w-32"><label className="label flex items-center gap-1.5"><input type="checkbox" checked={ticket.on} onChange={(event) => setTicket({ ...ticket, on: event.target.checked })} />티켓 키</label>
        <input aria-label="키 접두어" className="field font-mono uppercase" maxLength={10} pattern="[A-Za-z][A-Za-z0-9]*" placeholder="YG" disabled={!ticket.on} required={ticket.on} value={ticket.prefix} onChange={(event) => setTicket({ ...ticket, prefix: event.target.value })} /></div>}
      <button className="btn btn-primary h-8"><Plus />만들기</button>
    </form>
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_280px] 2xl:grid-cols-[minmax(0,1fr)_360px]">
      <div className="min-w-0">{loading ? <p role="status" className="empty">기획을 불러오는 중…</p> : error ? <p role="alert" className="alert">{error}</p> : goals.length ? <PlanningTree goals={goals} selectedId={selectedId} onSelect={(item) => setSelectedId(item.id)} onStatusChange={updateStatus} /> : <p className="card empty">아직 기획 항목이 없습니다. 목표부터 만들어 보세요.</p>}</div>
      <aside aria-label="선택 항목" className="card p-4 lg:sticky lg:top-16">
        {!selected ? selectedId && !loading && !error ? <p role="alert" className="text-sm text-muted">항목을 찾을 수 없습니다 (404). 삭제되었거나 볼 수 있는 범위 밖일 수 있습니다.</p>
          : <p className="text-sm text-faint">항목을 선택하면 상세가 표시됩니다.</p> : <Detail key={`${selected.item.id}-${selected.item.updatedAt}`} node={selected} places={[...of('project'), ...of('milestone')]} save={(body) => send(`${paths[selected.kind]}/${selected.item.id}`, 'PATCH', body, `${kindLabels[selected.kind]}을(를) 저장하지 못했습니다.`)} />}
      </aside>
    </div>
  </section>;
}

/** Selected item: path, progress, details, and an edit form (title; milestone target day; epic placement). */
function Detail({ node, places, save }: { node: Node; places: Node[]; save: (body: object) => Promise<boolean> }) {
  const { kind, item } = node;
  const epic = kind === 'epic' ? item as PlanningEpic : undefined;
  const milestone = kind === 'milestone' ? item as PlanningMilestone : undefined;
  const placeOf = (value: PlanningEpic) => value.milestoneId ? `milestone:${value.milestoneId}` : value.projectId ? `project:${value.projectId}` : '';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const title = String(form.get('title')).trim();
    const body: Record<string, unknown> = title !== item.title ? { title } : {};
    if (milestone) { const day = String(form.get('targetDate') || '') || null; if (day !== milestone.targetDate) body.targetDate = day; }
    if (epic) {
      const place = String(form.get('place'));
      if (place !== placeOf(epic)) { const [placeKind, id] = place.split(':'); Object.assign(body, !place ? { projectId: null } : { [`${placeKind}Id`]: id }); }
    }
    if (Object.keys(body).length) void save(body);
  }
  return <div className="space-y-3">
    <div><p className="eyebrow">{kindLabels[kind]}{'key' in item && item.key && ` · ${item.key}`}</p><h2 className="mt-1 break-words text-lg font-semibold">{item.title}</h2>
      {node.path.length > 0 && <p className="mt-0.5 break-words text-xs text-faint">{node.path.join(' › ')}</p>}</div>
    {'progress' in item && <ProgressBar {...item.progress} />}
    {milestone?.targetDate && <p className="text-sm text-muted">목표일 {shortDay(milestone.targetDate)}</p>}
    {'status' in item && <IssueFacts item={item} />}
    <form onSubmit={submit} hidden={isViewer()} className="space-y-2 border-t border-line pt-3">
      <label className="block"><span className="label">제목</span><input name="title" className="field" required maxLength={200} defaultValue={item.title} /></label>
      {milestone && <label className="block"><span className="label">목표일</span><input name="targetDate" type="date" className="field" defaultValue={milestone.targetDate ?? ''} /></label>}
      {epic && <label className="block"><span className="label">배치</span><select name="place" className="field" defaultValue={placeOf(epic)}>
        <option value="">미배정 (프로젝트 없음)</option>
        {places.map((place) => <option key={place.item.id} value={`${place.kind}:${place.item.id}`}>{label(place)}</option>)}
      </select></label>}
      <button className="btn h-8">저장</button>
    </form>
  </div>;
}

function IssueFacts({ item }: { item: Issue }) {
  return <>
    <dl className="grid grid-cols-[72px_1fr] gap-y-2 text-sm">
      <dt className="text-muted">상태</dt><dd>{statusLabels[item.status]}</dd>
      {item.github && <><dt className="text-muted">GitHub</dt><dd className="flex flex-wrap gap-1"><GitHubChips issue={{ key: null, github: item.github }} /></dd></>}
      <dt className="text-muted">우선순위</dt><dd><PriorityBadge priority={item.priority} /></dd>
      <dt className="text-muted">일정</dt><dd>{item.dueAt || item.scheduledAt || item.targetAt ? <TodoDates todo={item} /> : <span className="text-faint">없음</span>}</dd>
      {item.hold && <><dt className="text-muted">보류</dt><dd className="space-y-1"><HoldBadge hold={item.hold} reason={item.holdReason} />{item.holdReason && <p className="text-xs text-muted">{item.holdReason}</p>}{item.scheduledAt && <p className="text-xs text-muted">예정일 {formatDue(item.scheduledAt, item.scheduledAllDay)}</p>}</dd></>}
      {item.estimateMinutes != null && <><dt className="text-muted">예상</dt><dd>{item.estimateMinutes}분</dd></>}
    </dl>
    {item.notes && <p className="whitespace-pre-wrap break-words rounded-md bg-sunken p-3 text-sm text-muted">{item.notes}</p>}
  </>;
}

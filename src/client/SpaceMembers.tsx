import { type FormEvent, useEffect, useState } from 'react';
import { Copy, UserPlus } from 'lucide-react';
import { clearInvite, switchSpace } from './space.js';
import { formatDateTime } from './format.js';
import type { SpaceSummary } from './space.js';

type Role = 'owner' | 'editor' | 'viewer';
type Scope = 'all' | 'selected';
type Member = { userId: string; email: string; role: Role; scope: Scope; createdAt: string; grantCount: number };
type Invite = { id: string; email: string; role: Exclude<Role, 'owner'>; scope: Scope; grantCount: number; expiresAt: string; createdAt: string; status: 'pending' | 'accepted' | 'revoked' | 'expired' };
type AuditEntry = { id: string; kind: string; actorEmail: string | null; targetEmail: string | null; payload: Record<string, unknown>; createdAt: string };

const roleLabel: Record<Role, string> = { owner: '소유자', editor: '편집자', viewer: '열람자' };
const scopeLabel = (scope: Scope, grants: number) => scope === 'all' ? '공간 전체' : `선택한 항목 ${grants}개`;
const statusLabel: Record<Invite['status'], string> = { pending: '대기', accepted: '수락됨', revoked: '폐기됨', expired: '만료됨' };
const kindLabel: Record<string, string> = { 'invite.create': '초대 생성', 'invite.revoke': '초대 폐기', 'invite.accept': '초대 수락',
  'member.role': '역할 변경', 'member.scope': '범위 변경', 'member.revoke': '멤버 회수' };
const word = (value: unknown) => value === 'all' ? '공간 전체' : value === 'selected' ? '선택한 항목' : roleLabel[value as Role] ?? String(value);

function describe(entry: AuditEntry): string {
  const { payload } = entry;
  const who = entry.targetEmail ?? (typeof payload.email === 'string' ? payload.email : '');
  const change = 'from' in payload ? ` (${word(payload.from)} → ${word(payload.to)})` : '';
  const why = payload.reason === 'replaced' ? ' (새 초대로 교체)' : '';
  return `${kindLabel[entry.kind] ?? entry.kind}${who ? ` · ${who}` : ''}${change}${why}`;
}

/**
 * The owner's member management for the current space: invite by link (copied and passed on by the owner; nothing is
 * sent), roles, scope, revoking members and invites, and the change log. Opening a space to everything needs a confirmation.
 */
/** `revision` changes when grants are saved in the scope panel: the list (with each member's item count) reloads. */
export function SpaceMembers({ token, space, onChange, revision = 0 }: { token: string; space: SpaceSummary; onChange?: () => void; revision?: number }) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [error, setError] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'viewer' | 'editor'>('viewer');
  const [days, setDays] = useState(7);
  const [scope, setScope] = useState<Scope>('selected');
  const [confirmAll, setConfirmAll] = useState(false);
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState<{ userId: string; action: 'revoke' | 'all' } | null>(null);
  const everything = space.personal ? '개인 공간의 모든 자료(문서·할 일·기획)' : '이 공간의 모든 자료';

  async function request(path: string, init?: RequestInit) {
    const response = await fetch(path, { ...init, headers });
    if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? '');
    return response.status === 204 ? null : response.json();
  }
  async function load() {
    try {
      const [m, i, a] = await Promise.all([request('/api/spaces/current/members'), request('/api/spaces/current/invites'), request('/api/spaces/current/audit')]);
      setMembers(m); setInvites(i); setAudit(a);
    } catch { setError('멤버 정보를 불러오지 못했습니다.'); }
  }
  useEffect(() => { void load(); }, [token, space.id, revision]);

  async function act(run: () => Promise<unknown>, failure: string) {
    setError('');
    try { await run(); } catch (caught) {
      const message = caught instanceof Error ? caught.message : '';
      setError(message === 'Already a member' ? '이미 이 공간의 멤버입니다. 역할을 바꾸려면 멤버 목록을 사용하세요.' : message === 'Invalid email' ? '이메일 형식을 확인하세요.' : failure);
    }
    setPending(null);
    await load();
    onChange?.(); // YG-138: the scope panel follows role, scope and revocation changes
  }

  function invite(event: FormEvent) {
    event.preventDefault();
    setLink(''); setCopied(false);
    void act(async () => {
      const { token: secret } = await request('/api/spaces/current/invites', { method: 'POST', body: JSON.stringify({ email, role, scope, expiresInDays: days }) });
      setLink(`${location.origin}/#invite/${secret}`);
      setEmail(''); setScope('selected'); setConfirmAll(false);
    }, '초대를 만들지 못했습니다.');
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied(true); } catch { setCopied(false); }
  }
  const change = (userId: string, body: { role?: string; scope?: Scope }) =>
    act(() => request(`/api/spaces/current/members/${userId}`, { method: 'PATCH', body: JSON.stringify(body) }), '멤버를 변경하지 못했습니다.');

  const live = invites.filter((item) => item.status === 'pending');
  const past = invites.filter((item) => item.status !== 'pending').slice(0, 10);

  return <section aria-label="공간 멤버" className="card p-4">
    <h2 className="text-lg font-semibold">공간 멤버</h2>
    <p className="text-sm text-muted">{space.name} · 초대 링크는 직접 전달하세요. 이메일은 발송되지 않습니다.</p>
    {error && <p role="alert" className="alert mt-3">{error}</p>}

    <form onSubmit={invite} className="mt-3 space-y-2" aria-label="멤버 초대">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="min-w-0"><label htmlFor="invite-email" className="label">초대할 이메일</label>
          <input id="invite-email" type="email" required maxLength={254} className="field" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@example.com" /></div>
        <div><label htmlFor="invite-role" className="label">역할</label>
          <select id="invite-role" className="field" value={role} onChange={(event) => setRole(event.target.value as 'viewer' | 'editor')}>
            <option value="viewer">열람자</option><option value="editor">편집자</option>
          </select></div>
        <div><label htmlFor="invite-days" className="label">만료</label>
          <select id="invite-days" className="field" value={days} onChange={(event) => setDays(Number(event.target.value))}>
            {[1, 7, 14, 30].map((value) => <option key={value} value={value}>{value}일</option>)}
          </select></div>
      </div>
      <fieldset>
        <legend className="label">공개 범위</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <label className="flex items-center gap-1.5"><input type="radio" name="invite-scope" checked={scope === 'selected'} onChange={() => { setScope('selected'); setConfirmAll(false); }} />선택한 항목만 (처음엔 없음)</label>
          <label className="flex items-center gap-1.5"><input type="radio" name="invite-scope" checked={scope === 'all'} onChange={() => setScope('all')} />공간 전체</label>
        </div>
        {scope === 'all' && <label className="mt-2 flex items-start gap-1.5 rounded-md border border-danger/30 bg-danger-soft p-2 text-sm text-danger">
          <input type="checkbox" className="mt-0.5" checked={confirmAll} onChange={(event) => setConfirmAll(event.target.checked)} />
          {everything}와 앞으로 추가되는 자료를 이 사람에게 공개합니다.
        </label>}
      </fieldset>
      <button className="btn btn-primary h-8" disabled={scope === 'all' && !confirmAll}><UserPlus />초대 링크 만들기</button>
    </form>
    {link && <div role="status" className="mt-3 rounded-md border border-accent/30 bg-accent-soft p-3 text-sm text-accent-ink">
      지금 복사해 직접 전달하세요. 이 링크는 다시 표시되지 않고, 초대한 이메일로 로그인해야 한 번 쓸 수 있습니다.
      <div className="mt-2 flex gap-2">
        <input readOnly aria-label="초대 링크" className="field min-w-0 flex-1 font-mono text-xs" value={link} onFocus={(event) => event.target.select()} />
        <button type="button" className="btn h-8" onClick={() => void copy()}><Copy />{copied ? '복사됨' : '링크 복사'}</button>
      </div>
    </div>}

    <h3 className="mt-5 text-sm font-semibold">멤버 {members.length}명</h3>
    <ul className="mt-2 divide-y divide-line rounded-md border border-line">
      {members.map((member) => <li key={member.userId} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1 truncate font-medium">{member.email || '(이메일 없음)'}</span>
        {member.role === 'owner'
          ? <span className="badge">소유자 · 공간 전체</span>
          : pending?.userId === member.userId
            ? <span className="flex flex-wrap items-center gap-2">
                <span className="text-danger">{pending.action === 'revoke' ? '즉시 접근이 끊깁니다. 회수할까요?' : `${everything}를 공개할까요?`}</span>
                <button type="button" className="btn btn-danger h-7 px-2" onClick={() => void (pending.action === 'revoke'
                  ? act(() => request(`/api/spaces/current/members/${member.userId}`, { method: 'DELETE' }), '멤버를 회수하지 못했습니다.')
                  : change(member.userId, { scope: 'all' }))}>{pending.action === 'revoke' ? '회수' : '전체 공개'}</button>
                <button type="button" className="btn btn-ghost h-7 px-2" onClick={() => setPending(null)}>취소</button>
              </span>
            : <span className="flex flex-wrap items-center gap-2">
                <select aria-label={`${member.email} 역할`} className="field h-7 w-auto" value={member.role} onChange={(event) => void change(member.userId, { role: event.target.value })}>
                  <option value="viewer">열람자</option><option value="editor">편집자</option>
                </select>
                <select aria-label={`${member.email} 범위`} className="field h-7 w-auto" value={member.scope}
                  onChange={(event) => event.target.value === 'all' ? setPending({ userId: member.userId, action: 'all' }) : void change(member.userId, { scope: 'selected' })}>
                  <option value="selected">{scopeLabel('selected', member.grantCount)}</option><option value="all">공간 전체</option>
                </select>
                <button type="button" className="btn btn-ghost btn-danger h-7 px-2" onClick={() => setPending({ userId: member.userId, action: 'revoke' })}>회수</button>
              </span>}
      </li>)}
    </ul>

    <h3 className="mt-5 text-sm font-semibold">대기 중인 초대 {live.length}개</h3>
    {live.length === 0 ? <p className="mt-1 text-sm text-faint">없음</p>
      : <ul className="mt-2 divide-y divide-line rounded-md border border-line">{live.map((item) => <li key={item.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1 truncate font-medium">{item.email}</span>
        <span className="text-xs text-muted">{roleLabel[item.role]} · {scopeLabel(item.scope, item.grantCount)} · {formatDateTime(item.expiresAt)} 만료</span>
        <button type="button" className="btn btn-ghost btn-danger h-7 px-2" onClick={() => void act(() => request(`/api/spaces/current/invites/${item.id}`, { method: 'DELETE' }), '초대를 폐기하지 못했습니다.')}>폐기</button>
      </li>)}</ul>}
    {past.length > 0 && <details className="mt-2 text-sm">
      <summary className="cursor-pointer text-muted">지난 초대 {past.length}개</summary>
      <ul className="mt-2 space-y-1">{past.map((item) => <li key={item.id} className="flex flex-wrap gap-2">
        <span className="min-w-0 truncate">{item.email}</span><span className="badge">{statusLabel[item.status]}</span>
        <span className="text-xs text-faint">{formatDateTime(item.createdAt)}</span>
      </li>)}</ul>
    </details>}

    <details className="mt-4 text-sm">
      <summary className="cursor-pointer font-semibold">변경 기록</summary>
      {audit.length === 0 ? <p className="mt-1 text-faint">없음</p>
        : <ol className="mt-2 space-y-1">{audit.map((entry) => <li key={entry.id} className="flex flex-wrap gap-x-2">
          <span className="text-xs text-faint tabular-nums">{formatDateTime(entry.createdAt)}</span>
          <span className="min-w-0 break-all">{describe(entry)}</span>
          {entry.actorEmail && <span className="text-xs text-faint">by {entry.actorEmail}</span>}
        </li>)}</ol>}
    </details>
  </section>;
}

/**
 * An invite link, once signed in: accepting joins the space and opens it. Any failure reads the same (the server does not
 * say whether the invite exists), with the likely reasons.
 */
export function InviteAccept({ token, invite, email }: { token: string; invite: string; email?: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  async function accept() {
    setState('busy');
    const response = await fetch('/api/spaces/invites/accept', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ token: invite }) }).catch(() => null);
    if (!response?.ok) return setState('failed');
    clearInvite();
    switchSpace((await response.json() as SpaceSummary).id);
  }
  const leave = () => { clearInvite(); switchSpace(null); };
  return <main className="grid min-h-dvh place-items-center p-6">
    <div className="card w-full max-w-sm space-y-3 p-5 text-center">
      <h1 className="text-lg font-semibold">공간 초대</h1>
      {state === 'failed'
        ? <><p role="alert" className="alert text-left">이 초대를 사용할 수 없습니다. 만료·폐기되었거나 이미 사용되었을 수 있고, 초대받은 이메일과 다른 계정으로 로그인했을 수도 있습니다.</p>
          <button type="button" className="btn w-full" onClick={leave}>내 공간으로</button></>
        : <><p className="text-sm text-muted">초대를 수락하면 그 공간의 멤버가 됩니다.{email && <> 로그인한 계정: <span className="break-all text-ink">{email}</span></>}</p>
          <div className="flex justify-center gap-2">
            <button type="button" className="btn" onClick={leave} disabled={state === 'busy'}>나중에</button>
            <button type="button" className="btn btn-primary" onClick={() => void accept()} disabled={state === 'busy'}>초대 수락</button>
          </div></>}
    </div>
  </main>;
}

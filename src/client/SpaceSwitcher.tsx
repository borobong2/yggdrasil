import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { type Role, type SpaceSummary, spaceId, switchSpace } from './space.js';

const roleLabel: Record<Role, string> = { owner: '소유자', editor: '편집자', viewer: '열람자' };
const auth = (token: string): Record<string, string> => token ? { authorization: `Bearer ${token}` } : {};

export type CurrentSpace = { status: 'loading' } | { status: 'ok'; space: SpaceSummary } | { status: 'denied' } | { status: 'error' };

/** The tab's space as the server resolved it. A user without a personal space opens the first space they belong to. */
export function useCurrentSpace(token: string, ready: boolean): CurrentSpace {
  const [state, setState] = useState<CurrentSpace>({ status: 'loading' });
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void (async () => {
      const response = await fetch('/api/spaces/current', { headers: auth(token) }).catch(() => null);
      if (!live) return;
      if (response?.ok) {
        return setState({ status: 'ok', space: await response.json() as SpaceSummary });
      }
      if (response?.status === 404 && !spaceId) {
        const listed = await fetch('/api/spaces', { headers: auth(token) }).catch(() => null);
        const spaces: SpaceSummary[] = listed?.ok ? await listed.json() : [];
        if (live && spaces[0]) return switchSpace(spaces[0].id);
      }
      if (live) setState({ status: response?.status === 404 ? 'denied' : 'error' });
    })();
    return () => { live = false; };
  }, [token, ready]);
  return state;
}

/** A space link the user cannot open: says nothing about whether it exists, and does not move them anywhere. */
export function SpaceUnavailable({ status }: { status: 'denied' | 'error' }) {
  return <main className="grid min-h-dvh place-items-center p-6">
    <div className="max-w-sm space-y-3 text-center">
      <h1 className="text-lg font-semibold">{status === 'denied' ? '접근할 수 없는 공간' : '공간을 불러오지 못했습니다'}</h1>
      <p className="text-sm text-muted">{status === 'denied' ? '이 링크의 공간을 열 권한이 없습니다.' : '잠시 후 다시 시도해 주세요.'}</p>
      <div className="flex justify-center gap-2">
        {status === 'error' && <button type="button" className="btn" onClick={() => location.reload()}>다시 시도</button>}
        <button type="button" className="btn btn-primary" onClick={() => switchSpace(null)}>내 공간으로</button>
      </div>
    </div>
  </main>;
}

/** Current space name and the user's role; switching or creating a space reloads the tab into it. */
export function SpaceSwitcher({ token, space, compact = false }: { token: string; space: SpaceSummary; compact?: boolean }) {
  const [spaces, setSpaces] = useState<SpaceSummary[]>([space]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    void fetch('/api/spaces', { headers: auth(token) }).then(async (response) => { if (response.ok) setSpaces(await response.json()); }).catch(() => {});
  }, [token]);
  const options = spaces.some((item) => item.id === space.id) ? spaces : [space, ...spaces];

  async function create(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const response = await fetch('/api/spaces', { method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify({ name: trimmed }) }).catch(() => null);
    if (!response?.ok) return setError('공간을 만들지 못했습니다.');
    switchSpace((await response.json() as SpaceSummary).id);
  }

  const label = `${space.personal ? '개인' : '공유'} · ${roleLabel[space.role]}`;
  if (compact) return <label className="flex min-w-0 items-center">
    <span className="sr-only">공간 ({label})</span>
    <select className="field h-8 max-w-36 truncate text-sm" value={space.id} onChange={(event) => { const next = options.find((item) => item.id === event.target.value); if (next) switchSpace(next.personal ? null : next.id); }}>
      {options.map((item) => <option key={item.id} value={item.id}>{item.name} · {roleLabel[item.role]}</option>)}
    </select>
  </label>;

  return <div className="mb-3 space-y-1.5 px-1">
    <label className="block">
      <span className="sr-only">공간</span>
      <select className="field w-full text-sm font-medium" value={space.id} onChange={(event) => { const next = options.find((item) => item.id === event.target.value); if (next) switchSpace(next.personal ? null : next.id); }}>
        {options.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    <p className="px-1 text-xs text-muted" data-testid="space-role">{label}</p>
    {/* A guest (signed in only by invite or membership) has no personal space and cannot create spaces. */}
    {!spaces.some((item) => item.personal) ? null : creating
      ? <form onSubmit={create} className="space-y-1.5">
          <input autoFocus className="field w-full text-sm" aria-label="새 공간 이름" maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="새 공간 이름" />
          {error && <p role="alert" className="alert">{error}</p>}
          <div className="flex gap-1.5">
            <button type="submit" className="btn btn-primary flex-1" disabled={!name.trim()}>만들기</button>
            <button type="button" className="btn btn-ghost" onClick={() => { setCreating(false); setName(''); setError(''); }}>취소</button>
          </div>
        </form>
      : <button type="button" className="btn btn-ghost w-full justify-start text-sm" onClick={() => setCreating(true)}><Plus />새 공간</button>}
  </div>;
}

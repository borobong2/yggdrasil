import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, CalendarCheck, CalendarDays, FileText, Inbox, ListTree, NotebookPen, MoreHorizontal, Settings, SquareKanban } from 'lucide-react';
import './styles.css';
import { LoginScreen, SessionPanel, TreeMark, useAuth } from './LoginView.js';
import { PatSettings } from './PatSettings.js';
import { GitHubSettings, TicketPrefixSettings } from './GitHubSettings.js';
import { BriefingSettings } from './BriefingSettings.js';
import { SpaceScopes } from './SpaceScopes.js';
import { DocumentsWorkspace } from './DocumentsWorkspace.js';
import { EvidenceList } from './EvidenceList.js';
import { PlanningView } from './PlanningView.js';
import { SearchCommand } from './SearchCommand.js';
import { BoardView } from './BoardView.js';
import { ActivityTimeline } from './ActivityTimeline.js';
import { InboxView } from './InboxView.js';
import { TodayView } from './TodayView.js';
import { CalendarView } from './CalendarView.js';
import { ReviewView } from './ReviewView.js';
import { PublicShare } from './PublicShare.js';
import { ACCESS_LOST, ACCESS_LOST_TEXT, appHash, installSpace, pendingInvite, setRole, takeInvite } from './space.js';
import { setDraftUser } from './drafts.js';
import { InviteAccept, SpaceMembers } from './SpaceMembers.js';
import { type CurrentSpace, SpaceSwitcher, SpaceUnavailable, useCurrentSpace } from './SpaceSwitcher.js';

const tabs = [
  { id: 'today', label: '오늘', icon: CalendarCheck },
  { id: 'calendar', label: '캘린더', icon: CalendarDays },
  { id: 'inbox', label: '인박스', icon: Inbox },
  { id: 'documents', label: '문서', icon: FileText },
  { id: 'planning', label: '기획', icon: ListTree },
  { id: 'board', label: '보드', icon: SquareKanban },
  { id: 'activity', label: '활동', icon: Activity },
  { id: 'review', label: '회고', icon: NotebookPen },
  { id: 'settings', label: '설정', icon: Settings },
] as const;
type Tab = typeof tabs[number]['id'];
// Inbox (captures, AI planning) and review run only in the user's own personal space.
const personalTabs: readonly Tab[] = ['inbox', 'review'];

// Hash routing: `#/board` selects a tab; record anchors (`#document-…`, `#issue-…`) jump to the owning tab.
function tabFromHash(current: Tab): Tab {
  const hash = appHash().slice(1);
  const direct = tabs.find((tab) => hash === `/${tab.id}` || hash.startsWith(`/${tab.id}/`)); // #/calendar/week/2026-10-13
  if (direct) return direct.id;
  if (hash.startsWith('document-')) return 'documents';
  if (/^(goal|project|milestone|epic|issue)-/.test(hash)) return 'planning';
  if (hash.startsWith('capture-')) return 'inbox';
  return current;
}

function App() {
  const auth = useAuth();
  const [tab, setTab] = useState<Tab>(() => tabFromHash('today'));
  const [activityRevision, setActivityRevision] = useState(0);
  const refreshActivity = () => setActivityRevision((revision) => revision + 1);

  useEffect(() => {
    const onHash = () => setTab(tabFromHash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => { window.scrollTo(0, 0); }, [tab]);

  if (auth.config?.supabaseUrl && !auth.session) return <LoginScreen auth={auth} />;
  const invite = pendingInvite();
  if (invite && (auth.config || auth.session)) return <InviteAccept token={auth.token} invite={invite} email={auth.session?.user?.email} />;
  return <SignedIn auth={auth} tab={tab} activityRevision={activityRevision} refreshActivity={refreshActivity} />;
}

function SignedIn({ auth, tab, activityRevision, refreshActivity }: { auth: ReturnType<typeof useAuth>; tab: Tab; activityRevision: number; refreshActivity: () => void }) {
  const { token } = auth;
  const current: CurrentSpace = useCurrentSpace(token, Boolean(auth.config || auth.session));
  const [membersRevision, setMembersRevision] = useState(0); // a member change in SpaceMembers reloads SpaceScopes
  const [grantsRevision, setGrantsRevision] = useState(0); // saved grants in SpaceScopes reload SpaceMembers' counts
  const [accessLost, setAccessLost] = useState(false);
  useEffect(() => {
    const lost = () => setAccessLost(true);
    window.addEventListener(ACCESS_LOST, lost);
    return () => window.removeEventListener(ACCESS_LOST, lost);
  }, []);
  if (!auth.config && !auth.session || current.status === 'loading') return <main className="grid min-h-dvh place-items-center text-sm text-muted">
    {auth.error ? <p role="alert" className="alert">{auth.error}</p> : <p role="status">불러오는 중…</p>}
  </main>;
  if (current.status !== 'ok') return <SpaceUnavailable status={current.status} />;
  const { space } = current;
  setRole(space.role); // fixed for the page: views read it while rendering
  setDraftUser(auth.session?.user?.email ?? ''); // YG-139: kept drafts are this user's only
  const shown = tabs.filter((item) => space.personal || !personalTabs.includes(item.id));
  if (!shown.some((item) => item.id === tab)) tab = 'today';

  const active = tabs.find((item) => item.id === tab)!;
  return <div className="min-h-dvh md:grid md:grid-cols-[208px_minmax(0,1fr)]">
    <aside className="hidden border-r border-line bg-sunken/60 md:block">
      <div className="sticky top-0 flex h-dvh flex-col gap-1 p-3">
        <div className="mb-3 flex items-center gap-2 px-2 pt-1"><TreeMark className="size-6" /><span className="font-semibold tracking-tight">Yggdrasil</span></div>
        <SpaceSwitcher token={token} space={space} />
        <Nav tab={tab} shown={shown} />
      </div>
    </aside>
    <div className="min-w-0 pb-20 md:pb-0">
      <header className="sticky top-0 z-20 flex h-12 items-center gap-3 border-b border-line bg-canvas/90 px-4 backdrop-blur md:px-6 xl:px-8">
        <TreeMark className="size-6 md:hidden" />
        <h1 className="min-w-0 flex-1 truncate font-semibold">{active.label}</h1>
        <div className="md:hidden"><SpaceSwitcher token={token} space={space} compact /></div>
        <SearchCommand token={token} />
      </header>
      {/* YG-47: views use the full content width (cap 2000px for ultra-wide), left-aligned with the header; no centered column. */}
      <main className="w-full max-w-[2000px] px-4 py-5 md:px-6 md:py-6 xl:px-8">
        {space.role === 'viewer' && <p role="note" className="mb-4 text-sm text-muted">보기 전용 멤버입니다. 내용을 읽을 수 있고 편집할 수는 없습니다.</p>}
        {accessLost && <div role="alert" className="alert mb-4 flex items-start gap-2"><span className="min-w-0 flex-1">{ACCESS_LOST_TEXT}. 저장하지 못한 내용은 화면에 그대로 남아 있으니 필요하면 복사해 두세요.</span>
          <button type="button" aria-label="알림 닫기" onClick={() => setAccessLost(false)}>×</button></div>}
        {tab === 'today' && <TodayView token={token} onActivity={refreshActivity} />}
        {tab === 'calendar' && <CalendarView token={token} onActivity={refreshActivity} />}
        {tab === 'inbox' && <InboxView token={token} onActivity={refreshActivity} />}
        {tab === 'documents' && <DocumentsWorkspace token={token} />}
        {tab === 'planning' && <PlanningView token={token} />}
        {tab === 'board' && <div className="space-y-6"><BoardView token={token} onActivity={refreshActivity} /><EvidenceList token={token} onActivity={refreshActivity} /></div>}
        {tab === 'activity' && <ActivityTimeline token={token} revision={activityRevision} />}
        {tab === 'review' && <ReviewView token={token} onActivity={refreshActivity} />}
        {tab === 'settings' && <div className="max-w-2xl space-y-4"><SessionPanel auth={auth} />{space.role === 'owner' && <SpaceMembers token={token} space={space} revision={grantsRevision} onChange={() => setMembersRevision((value) => value + 1)} />}{space.role === 'owner' && <SpaceScopes token={token} revision={membersRevision} onSaved={() => setGrantsRevision((value) => value + 1)} />}{space.personal && <><PatSettings token={token} /><GitHubSettings token={token} /></>}{space.role === 'owner' && <TicketPrefixSettings token={token} />}{space.personal && <BriefingSettings token={token} />}</div>}
      </main>
    </div>
    <MobileNav tab={tab} shown={shown} more={<SpaceSwitcher token={token} space={space} />} />
  </div>;
}

const mobileTabs = ['today', 'board', 'calendar'] as const;

function MobileNav({ tab, shown, more: spaceMenu }: { tab: Tab; shown: readonly (typeof tabs)[number][]; more: React.ReactNode }) {
  const more = useRef<HTMLDivElement>(null);
  const secondary = shown.filter((item) => !mobileTabs.some((id) => id === item.id));
  const active = secondary.find((item) => item.id === tab);
  useEffect(() => {
    const close = () => more.current?.hidePopover();
    window.addEventListener('hashchange', close);
    const desktop = window.matchMedia('(min-width: 768px)');
    const resize = () => { if (desktop.matches) close(); };
    desktop.addEventListener('change', resize);
    return () => {
      window.removeEventListener('hashchange', close);
      desktop.removeEventListener('change', resize);
    };
  }, []);

  return <nav aria-label="주 메뉴 (모바일)" className="mobile-nav fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden">
    {mobileTabs.map((id) => {
      const item = tabs.find((item) => item.id === id)!;
      return <a key={id} href={`#/${id}`} aria-current={id === tab ? 'page' : undefined} className="mobile-nav-tab">
        <item.icon aria-hidden="true" className="size-5" strokeWidth={1.75} />{item.label}
      </a>;
    })}
    <button type="button" popoverTarget="mobile-more" className="mobile-nav-tab" data-active={active ? true : undefined}
      aria-label={active ? `더보기, 현재 ${active.label}` : '더보기'}>
      <MoreHorizontal aria-hidden="true" className="size-5" strokeWidth={1.75} />더보기
    </button>
    <div ref={more} id="mobile-more" popover="auto" className="mobile-nav-more" aria-label="더보기 메뉴">
      <p className="px-3 py-2 text-sm font-semibold">더보기</p>
      {spaceMenu}
      <div className="grid grid-cols-2 gap-1">
        {secondary.map((item) => <a key={item.id} href={`#/${item.id}`} aria-current={item.id === tab ? 'page' : undefined}
          onClick={() => more.current?.hidePopover()} className="mobile-nav-more-link">
          <item.icon aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />{item.label}
        </a>)}
      </div>
    </div>
  </nav>;
}

function Nav({ tab, shown }: { tab: Tab; shown: readonly (typeof tabs)[number][] }) {
  return <nav aria-label="주 메뉴" className="flex flex-col gap-0.5">
    {shown.map((item) => <a key={item.id} href={`#/${item.id}`} aria-current={item.id === tab ? 'page' : undefined}
      className="flex h-8 items-center gap-2.5 rounded-md px-2 text-sm font-medium text-muted hover:bg-line/60 hover:text-ink aria-[current=page]:bg-surface aria-[current=page]:text-ink aria-[current=page]:shadow-card">
      <item.icon className="size-4" strokeWidth={1.75} />{item.label}
    </a>)}
  </nav>;
}

// `/s/<token>` is the anonymous read-only view (YG-113): no sign-in, navigation or editor.
const isPublic = location.pathname.startsWith('/s/');
if (!isPublic) { takeInvite(); installSpace(); }
createRoot(document.getElementById('root')!).render(isPublic ? <PublicShare /> : <App />);

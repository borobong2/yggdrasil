import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { ArrowLeft, ChevronRight, Clock, FileText, Globe, Link, MoveHorizontal, Plus, RotateCcw, SmilePlus, Trash2 } from 'lucide-react';
import type { Document, DocumentFormat, Issue } from '../contracts/items.js';
import { BlockEditor } from './BlockEditor.js';
import { HtmlDocument } from './HtmlDocument.js';
import { RowDrawer } from './RowDrawer.js';
import { RowProperties } from './RowProperties.js';
import { onCellStatus, retryUnsaved, unsavedCells, updateRowValue } from './database-api.js';
import type { PropertyValue } from '../contracts/databases.js';
import type { DatabaseContext } from './BlockEditor.js';
import { formatDateTime, statusLabels } from './format.js';
import { FileToken, reportUpload, startUpload, useUploadFailure } from './files.js';
import { ACCESS_LOST_TEXT, accessLost, appHash, isSpaceOwner, isViewer, replaceHash, spaceHash } from './space.js';
import { DatabaseTable } from './DatabaseTable.js';
import { draftFor, dropDraft, keepDraft } from './drafts.js';
import { ReadOnlyBody } from './PublicShare.js';

type Props = { token: string };
type Status = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'denied';
type SaveJob = { id: string; changes: Record<string, unknown> };
type Zone = 'before' | 'after' | 'inside';
const visualRoute = () => appHash() === '#/documents/visuals' || appHash().startsWith('#/documents/visuals/');
const StudyVisuals = lazy(() => import('./StudyVisuals.js').catch(() => ({ default: () => <div role="alert" className="alert">시각화를 불러오지 못했습니다. <button type="button" className="underline" onClick={() => location.reload()}>다시 불러오기</button></div> })));
const json = { 'content-type': 'application/json' };
const untitled = '제목 없음';
const emojis = ['📄', '📝', '📌', '💡', '🎯', '🚀', '🧭', '🗂️', '📚', '🧪', '🛠️', '🐛', '✅', '📅', '📈', '💬', '🔒', '🌱', '🌳', '⭐', '🔥', '🧩', '🎨', '⚙️', '📦', '🧠', '🗺️', '🔍', '❤️', '🏁'];
const statusText: Record<Status, string> = { idle: '', dirty: '저장 대기…', saving: '저장 중…', saved: '저장됨', error: '저장 실패 · 다시 시도', denied: `${ACCESS_LOST_TEXT} · 쓴 내용은 남아 있음` };
const expandedKey = 'yggdrasil-docs-expanded';
const wideKey = 'yggdrasil-docs-wide';
// `#document-<page>` opens a page; `/row-<id>` adds one of its database rows in the side panel.
const route = () => appHash().match(/^#document-([0-9a-f-]{36})(?:\/row-([0-9a-f-]{36}))?$/);
const hashId = () => route()?.[1] ?? null;
const hashRow = () => route()?.[2] ?? null;
const hashFor = (id: string | null, row: string | null = null) => id ? `#document-${id}${row ? `/row-${row}` : ''}` : '#/documents';

export function DocumentsWorkspace({ token }: Props) {
  const [showVisuals, setShowVisuals] = useState(visualRoute);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [trash, setTrash] = useState<Document[] | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(hashId);
  const [rowId, setRowId] = useState<string | null>(hashRow);
  const [full, setFull] = useState(false);
  const rowSeq = useRef(0); // the latest row request wins; an older one finishing late does nothing
  const rowPushed = useRef(false); // the open row added a history entry, so closing goes back over it
  const rowTrigger = useRef<HTMLElement | null>(null);
  const shownRow = useRef<string | null>(null);
  const shown = useRef({ id: selectedId, row: rowId });
  shown.current = { id: selectedId, row: rowId };
  const [links, setLinks] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(() => { try { return new Set(JSON.parse(localStorage.getItem(expandedKey) ?? '[]')); } catch { return new Set(); } });
  // YG-47: editor keeps a ~800px reading measure; 전체 폭 lets it use the whole area (remembered per browser).
  const [wide, setWide] = useState(() => { try { return localStorage.getItem(wideKey) === '1'; } catch { return false; } });
  const toggleWide = () => { setWide(!wide); try { localStorage.setItem(wideKey, wide ? '0' : '1'); } catch { /* private mode */ } };
  const [newFormat, setNewFormat] = useState<DocumentFormat>('markdown');
  const [status, setStatus] = useState<Status>('idle');
  const [restored, setRestored] = useState(0); // remounts the editor with a restored draft
  const [error, setError] = useState('');
  const uploadFailure = useUploadFailure();
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; over?: string | null; zone?: Zone } | null>(null);
  const pending = useRef(new Map<string, SaveJob>());
  const saving = useRef<Promise<boolean> | null>(null);
  // The open row's property edits go through the database store shared with its table; leaving waits for them.
  const valuesOf = useRef<{ databaseId: string; rowId: string } | null>(null);
  // The open row as its table last read it: deleted there, its failed values cannot save and must not keep the panel
  // open (they stay in the store, shown again if it is restored). Any other failure keeps the panel open.
  const goneRow = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const titleInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLElement>(null);
  // Property and cell inputs commit on blur. Leaving (Back, another row, closing, unload) must not skip that:
  // blurring first puts the draft into the save queue before it is flushed.
  const commitDraft = () => { const field = document.activeElement; if ((field instanceof HTMLInputElement || field instanceof HTMLSelectElement) && root.current?.contains(field)) field.blur(); };
  const iconPicker = useRef<HTMLDivElement>(null);
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

  const selected = documents.find((d) => d.id === selectedId) ?? null;
  const htmlSelected = selected?.format === 'html';
  // Database rows live in their table. A page whose parent is not listed (out of a member's scope) is a top-level page here.
  const listed = new Set(documents.map((d) => d.id));
  const children = (parentId: string | null) => documents.filter((d) => (d.parentId === parentId || parentId === null && !listed.has(d.parentId!)) && !d.databaseId);
  const ancestors = (doc: Document | null): Document[] => { const chain: Document[] = []; for (let d = doc; d?.parentId;) { d = documents.find((x) => x.id === d!.parentId) ?? null; if (d) chain.unshift(d); } return chain; };
  const isInside = (id: string, ancestorId: string) => ancestors(documents.find((d) => d.id === id) ?? null).some((d) => d.id === ancestorId);

  async function load() {
    const [docs, work] = await Promise.all([fetch('/api/documents', { headers }), fetch('/api/issues', { headers })]);
    setLoading(false);
    if (!docs.ok || !work.ok) return setError('문서를 불러오지 못했습니다.');
    setDocuments(await docs.json()); setIssues(await work.json()); setError('');
  }
  async function loadTrash() { const response = await fetch('/api/documents?archived=true', { headers }); if (response.ok) setTrash(await response.json()); }

  useEffect(() => { if (!showVisuals) void load(); }, [token, showVisuals]);
  useEffect(() => { try { localStorage.setItem(expandedKey, JSON.stringify([...expanded])); } catch { /* per-viewer convenience only */ } }, [expanded]);
  useEffect(() => {
    const onHash = async () => {
      commitDraft();
      const target = location.hash; const app = appHash();
      if (!hashRow()) rowPushed.current = false;
      if (!visualRoute() && !hashId() && app !== '#/documents') return;
      // Do not reload server documents over unsaved local edits when crossing the visual view.
      if (!await flush()) {
        // Back/forward already moved the URL; put it back to what is on screen, which stays open with its edits.
        if (location.hash === target) replaceHash(hashFor(shown.current.id, shown.current.row));
        return;
      }
      if (location.hash !== target) return;
      setShowVisuals(visualRoute());
      const id = hashId(); if (id || app === '#/documents') await open(id, hashRow());
    };
    const onLeave = () => {
      commitDraft();
      const send = (path: string, body: unknown, saved?: () => void) => void fetch(path, { method: 'PATCH', headers: { ...headers, ...json }, body: JSON.stringify(body), keepalive: true }).then((response) => { if (response.ok) saved?.(); }, () => {});
      for (const job of pending.current.values()) send(`/api/documents/${job.id}`, job.changes, () => dropDraft(`document:${job.id}`));
      const open = valuesOf.current;
      if (open) for (const cell of unsavedCells(open.databaseId)) if (cell.rowId === open.rowId && cell.propertyId !== 'title') send(`/api/databases/${open.databaseId}/rows/${open.rowId}`, { values: { [cell.propertyId]: cell.value } });
    };
    window.addEventListener('hashchange', onHash); window.addEventListener('pagehide', onLeave);
    return () => { window.removeEventListener('hashchange', onHash); window.removeEventListener('pagehide', onLeave); onLeave(); };
  }, [token]);
  // The cleanup above already sent what was unsaved; a late autosave would overwrite newer edits.
  useEffect(() => () => { window.clearTimeout(timer.current); pending.current.clear(); }, []);
  useEffect(() => {
    if (!selectedId) return setLinks([]);
    let current = true;
    void fetch(`/api/documents/${selectedId}/issue-links`, { headers }).then(async (response) => { if (current) setLinks(response.ok ? (await response.json()).map((link: { issueId: string }) => link.issueId) : []); });
    return () => { current = false; };
  }, [selectedId, token]);

  async function flush(): Promise<boolean> {
    window.clearTimeout(timer.current);
    if (saving.current) {
      if (!await saving.current) return false;
      return flush();
    }
    const job = pending.current.values().next().value;
    if (!job) return valuesSaved();
    pending.current.delete(job.id); setStatus('saving');
    const save = async () => {
      const response = await fetch(`/api/documents/${job.id}`, { method: 'PATCH', headers: { ...headers, ...json }, body: JSON.stringify(job.changes) }).catch(() => null);
      if (!response?.ok) {
        const newer = pending.current.get(job.id);
        pending.current.set(job.id, { id: job.id, changes: { ...job.changes, ...newer?.changes } });
        setStatus(accessLost(response?.status) ? 'denied' : 'error'); return false;
      }
      const saved: Document = await response.json();
      if (!pending.current.has(job.id)) dropDraft(`document:${job.id}`);
      setDocuments((all) => all.map((d) => d.id === saved.id ? { ...d, updatedAt: saved.updatedAt } : d));
      if (!pending.current.size) setStatus('saved');
      return true;
    };
    const task = save(); saving.current = task;
    let ok: boolean;
    try { ok = await task; } finally { if (saving.current === task) saving.current = null; }
    return ok ? flush() : false;
  }
  function edit(id: string, changes: Partial<Pick<Document, 'title' | 'body' | 'icon'>>) {
    setDocuments((all) => all.map((d) => d.id === id ? { ...d, ...changes } : d));
    const saveable = changes.title !== undefined && !changes.title.trim() ? { ...changes, title: undefined } : changes; // a blank title stays local until typed
    if (Object.values(saveable).every((value) => value === undefined)) return;
    pending.current.set(id, { id, changes: { ...pending.current.get(id)?.changes, ...saveable } });
    keepDraft(`document:${id}`, saveable);
    setStatus('dirty');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), 700);
  }
  /** One property of the open row: saved in order with the table's edits of the same cell (the last edit wins). */
  function editValue(databaseId: string, rowId: string, propertyId: string, value: PropertyValue | null) {
    setStatus('saving');
    void updateRowValue(databaseId, rowId, propertyId, value, { headers }).then((saved) => {
      if (!saved) return setStatus('error');
      if (!pending.current.size && !unsavedCells(databaseId).some((cell) => cell.rowId === rowId)) setStatus('saved');
    });
  }
  /** Resolves once the open row has no property edit in flight: true if none failed (a deleted row's never count). */
  function valuesSaved(): Promise<boolean> {
    const open = valuesOf.current;
    if (!open || goneRow.current === open.rowId) return Promise.resolve(true);
    return new Promise((resolve) => {
      let stop = () => {};
      const check = () => {
        const mine = unsavedCells(open.databaseId).filter((cell) => cell.rowId === open.rowId);
        if (mine.some((cell) => cell.status === 'pending')) return;
        stop();
        if (mine.length) setStatus('error');
        resolve(!mine.length);
      };
      stop = onCellStatus(open.databaseId, check);
      check();
    });
  }
  /** The status line's retry: failed property edits of the open row again, then everything else. */
  async function retry() {
    const open = valuesOf.current;
    if (open) retryUnsaved(open.databaseId);
    if (await flush()) setStatus('saved');
  }

  async function open(id: string | null, row: string | null = null) {
    commitDraft();
    if (!await flush()) return;
    goneRow.current = null; // a newly shown row is guarded until its table says otherwise
    setSelectedId(id); setRowId(id ? row : null); setStatus('idle');
    if (!row) setFull(false);
    replaceHash(hashFor(id, row));
    if (id) setExpanded((current) => new Set([...current, ...ancestors(documents.find((d) => d.id === id) ?? null).map((d) => d.id)]));
  }

  /**
   * Opens a row of a database on this page in the side panel. What is unsaved is saved first, and a failed save
   * keeps the current row open (as switching pages does), so a quick A→B never drops or crosses edits.
   */
  async function openRow(id: string, trigger?: HTMLElement) {
    commitDraft();
    const seq = ++rowSeq.current;
    if (!await flush() || seq !== rowSeq.current) return;
    // A row added after the page list loaded: read it once. Never replace a copy we hold: it may carry unsaved edits.
    if (!documents.some((d) => d.id === id)) {
      const response = await fetch(`/api/documents/${id}`, { headers }).catch(() => null);
      const doc: Document | null = response?.ok ? await response.json().catch(() => null) : null;
      if (seq !== rowSeq.current) return;
      if (!doc) return setError('행 문서를 열지 못했습니다.');
      setDocuments((all) => all.some((d) => d.id === doc.id) ? all : [...all, doc]);
    }
    const host = hashId();
    if (!host) return;
    if (trigger) rowTrigger.current = trigger; // only now: a refused switch keeps focus returning to the open row's button
    // One history entry for the panel: Back closes it, switching rows replaces it.
    if (hashRow()) location.replace(spaceHash(hashFor(host, id)));
    else { rowPushed.current = true; location.hash = spaceHash(hashFor(host, id)); }
  }
  async function closeRow() {
    commitDraft();
    rowSeq.current++;
    if (!await flush()) return; // keep the panel and its edits on screen; the status offers a retry
    if (!hashRow()) { setRowId(null); setFull(false); return; }
    if (rowPushed.current) { rowPushed.current = false; history.back(); }
    else await open(hashId());
  }
  // Closing hands focus back to what opened the row, or to that row's open button if the table re-rendered.
  useEffect(() => {
    const closed = shownRow.current;
    shownRow.current = rowId;
    if (!closed || rowId) return;
    const trigger = rowTrigger.current?.isConnected ? rowTrigger.current : document.querySelector<HTMLElement>(`[data-open-row="${closed}"]`);
    rowTrigger.current = null;
    trigger?.focus({ preventScroll: true });
  }, [rowId]);

  async function create(parentId: string | null) {
    const response = await fetch('/api/documents', { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ title: untitled, parentId, format: newFormat }) });
    if (!response.ok) return setError('페이지를 만들지 못했습니다.');
    const doc: Document = await response.json();
    setDocuments((all) => [...all, doc]);
    if (parentId) setExpanded((current) => new Set([...current, parentId]));
    await open(doc.id);
    requestAnimationFrame(() => titleInput.current?.select());
  }

  async function archive(doc: Document) {
    await flush();
    const response = await fetch(`/api/documents/${doc.id}/archive`, { method: 'POST', headers });
    if (!response.ok) return setError('휴지통으로 옮기지 못했습니다.');
    if (selectedId && (selectedId === doc.id || isInside(selectedId, doc.id))) await open(doc.parentId);
    await load(); if (trash) await loadTrash();
  }
  async function restore(doc: Document) {
    const response = await fetch(`/api/documents/${doc.id}/restore`, { method: 'POST', headers });
    if (!response.ok) return setError('복원하지 못했습니다.');
    await Promise.all([load(), loadTrash()]);
  }

  async function drop(targetId: string | null, zone: Zone) {
    const dragId = drag?.id; setDrag(null);
    if (!dragId || dragId === targetId || targetId && isInside(targetId, dragId)) return; // never into its own subtree
    const target = documents.find((d) => d.id === targetId);
    const parentId = !target ? null : zone === 'inside' ? target.id : target.parentId;
    const siblings = children(parentId).filter((d) => d.id !== dragId);
    const index = !target || zone === 'inside' ? siblings.length : siblings.findIndex((d) => d.id === target.id) + (zone === 'after' ? 1 : 0);
    await flush();
    const response = await fetch(`/api/documents/${dragId}/move`, { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ parentId, index }) });
    if (!response.ok) setError('페이지를 옮기지 못했습니다.');
    if (parentId) setExpanded((current) => new Set([...current, parentId]));
    await load();
  }
  function dragOver(id: string, event: DragEvent<HTMLElement>) {
    if (!drag) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const y = (event.clientY - rect.top) / rect.height;
    const zone: Zone = y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
    if (drag.over !== id || drag.zone !== zone) setDrag({ ...drag, over: id, zone });
  }

  async function mention(issueId: string, documentId = selected?.id) {
    if (!documentId || documentId === selected?.id && links.includes(issueId)) return;
    const response = await fetch(`/api/documents/${documentId}/issue-links`, { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ issueId }) });
    if (documentId !== selected?.id) { if (!response.ok && response.status !== 400) setError('할 일을 연결하지 못했습니다.'); return; }
    if (response.ok || response.status === 400) setLinks((current) => current.includes(issueId) ? current : [...current, issueId]); // 400 = already linked
    else setError('할 일을 연결하지 못했습니다.');
  }

  async function share(doc: Document) {
    const off = !!doc.shareToken;
    if (!off && !await flush()) return; // publish what is on screen; turning off must never wait for a save
    const response = await fetch(`/api/documents/${doc.id}/share`, { method: off ? 'DELETE' : 'POST', headers }).catch(() => null);
    if (!response?.ok) return setError(off ? '공유를 해제하지 못했습니다. 링크가 아직 열려 있습니다.' : '공유하지 못했습니다.');
    const { shareToken }: Document = await response.json();
    setDocuments((all) => all.map((d) => d.id === doc.id ? { ...d, shareToken } : d));
    setCopied(null); setError('');
  }
  async function copyLink(shareToken: string) {
    const url = `${location.origin}/s/${shareToken}`;
    try { await navigator.clipboard.writeText(url); setCopied(shareToken); }
    catch { setError(`복사하지 못했습니다. 링크: ${url}`); }
  }

  // A render function, not a component: a nested component type would remount rows mid-drag.
  function row(doc: Document, depth: number) {
    const kids = children(doc.id);
    const isOpen = expanded.has(doc.id);
    const target = drag?.over === doc.id && drag.id !== doc.id ? drag.zone : undefined;
    return <li key={doc.id}>
      <div draggable={!viewer} data-doc={doc.id} aria-current={doc.id === selectedId || undefined}
        onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('application/x-yggdrasil-page', doc.id); setDrag({ id: doc.id }); }}
        onDragEnd={() => setDrag(null)} onDragOver={(event) => dragOver(doc.id, event)} onDrop={(event) => { event.preventDefault(); void drop(doc.id, drag?.zone ?? 'inside'); }}
        className={`group flex h-8 max-md:h-10 items-center gap-0.5 rounded-md pr-1 text-sm text-muted hover:bg-line/50 hover:text-ink aria-[current=true]:bg-accent-soft aria-[current=true]:font-medium aria-[current=true]:text-accent-ink
          ${target === 'inside' ? 'bg-accent-soft ring-1 ring-accent' : ''} ${target === 'before' ? 'shadow-[0_-2px_0_var(--color-accent)]' : ''} ${target === 'after' ? 'shadow-[0_2px_0_var(--color-accent)]' : ''} ${drag?.id === doc.id ? 'opacity-40' : ''}`}
        style={{ paddingLeft: 4 + depth * 14 }}>
        <button type="button" aria-label={isOpen ? '하위 페이지 접기' : '하위 페이지 펼치기'} aria-expanded={kids.length ? isOpen : undefined}
          className={`grid size-5 shrink-0 place-items-center rounded text-faint hover:bg-line hover:text-ink ${kids.length ? '' : 'invisible'}`}
          onClick={() => setExpanded((current) => { const next = new Set(current); if (!next.delete(doc.id)) next.add(doc.id); return next; })}>
          <ChevronRight className={`size-3.5 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
        </button>
        <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left" onClick={() => void open(doc.id)}>
          <span className="grid w-4 shrink-0 place-items-center text-[13px]">{doc.icon ?? <FileText className="size-3.5" />}</span>
          <span className="truncate">{doc.title || untitled}</span>
        </button>
        {!viewer && <span className="flex shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 max-md:opacity-100">
          <button type="button" aria-label={`${doc.title} 하위 페이지 추가`} className="grid size-6 max-md:size-9 place-items-center rounded text-faint hover:bg-line hover:text-ink" onClick={() => void create(doc.id)}><Plus className="size-3.5" /></button>
          <button type="button" aria-label={`${doc.title} 휴지통으로 이동`} className="grid size-6 max-md:size-9 place-items-center rounded text-faint hover:bg-line hover:text-danger" onClick={() => void archive(doc)}><Trash2 className="size-3.5" /></button>
        </span>}
      </div>
      {isOpen && kids.length > 0 && <ul>{kids.map((kid) => row(kid, depth + 1))}</ul>}
    </li>;
  }

  const openRowDoc = rowId ? documents.find((d) => d.id === rowId && d.parentId === selectedId && d.databaseId) ?? null : null;
  valuesOf.current = openRowDoc?.databaseId ? { databaseId: openRowDoc.databaseId, rowId: openRowDoc.id } : null;
  // Tables on the page open rows here and take titles from (and save them through) this workspace.
  const titles = Object.fromEntries(documents.filter((d) => d.databaseId).map((d) => [d.id, d.title || untitled]));
  const pageDatabases: DatabaseContext | undefined = selected ? { documentId: selected.id, headers, onOpenRow: (id, trigger) => void openRow(id, trigger), openRowId: rowId, onEditTitle: (id, title) => edit(id, { title }), titles } : undefined;
  // A database inside the open row: its rows open with that row promoted to the page.
  const rowDatabases: DatabaseContext | undefined = openRowDoc ? { documentId: openRowDoc.id, headers, onOpenRow: (id) => void open(openRowDoc.id, id), onEditTitle: (id, title) => edit(id, { title }), titles } : undefined;
  const saveStatus = status === 'error' || status === 'denied' ? <button type="button" className="underline text-danger" onClick={() => void retry()}>{statusText[status]}</button> : statusText[status];
  const viewer = isViewer();
  // An edit this browser kept but the server never took (signed out, or access lost then): offered back, not applied.
  const kept = selected && !viewer && !pending.current.has(selected.id) ? draftFor(`document:${selected.id}`) : null;
  const offered = kept && Object.entries(kept.changes).some(([key, value]) => selected![key as keyof Document] !== value) ? kept : null;
  function restoreDraft() { if (!selected || !offered) return; edit(selected.id, offered.changes); setRestored((n) => n + 1); }
  function discardDraft() { if (!selected) return; dropDraft(`document:${selected.id}`); setRestored((n) => n + 1); }
  const pages = documents.filter((d) => !d.databaseId); // database rows live in their table, not the page list
  const recent = [...pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4);
  const linked = issues.filter((issue) => links.includes(issue.id));
  if (showVisuals) return <Suspense fallback={<p role="status" className="py-12 text-center text-muted">시각화를 불러오는 중…</p>}><StudyVisuals /></Suspense>;

  async function openVisuals() { if (await flush()) { location.hash = spaceHash('#/documents/visuals'); setShowVisuals(true); } }

  return <section ref={root} aria-label="문서" className={`grid gap-4 ${htmlSelected ? 'xl:grid-cols-[280px_minmax(0,1fr)]' : 'md:grid-cols-[248px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]'} md:gap-6`}>
    <aside aria-label="페이지 목록" className={`h-fit space-y-4 md:sticky md:top-16 ${selected ? htmlSelected ? 'max-xl:hidden' : 'max-md:hidden' : ''}`}>
      {pages.length > 3 && <div>
        <h2 className="eyebrow flex items-center gap-1 px-2 pb-1"><Clock className="size-3" />최근</h2>
        <ul>{recent.map((doc) => <li key={doc.id}><button type="button" onClick={() => void open(doc.id)} className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-sm text-muted hover:bg-line/50 hover:text-ink">
          <span className="w-4 shrink-0 text-center text-[13px]">{doc.icon ?? '·'}</span><span className="truncate">{doc.title}</span></button></li>)}</ul>
      </div>}
      <button type="button" className="btn min-h-11 w-full justify-start" onClick={() => void openVisuals()}>시각화 모음</button>
      <div>
        <div className="flex items-center justify-between px-2 pb-1" onDragOver={(event) => { if (drag) { event.preventDefault(); if (drag.over !== null) setDrag({ ...drag, over: null }); } }} onDrop={(event) => { event.preventDefault(); void drop(null, 'after'); }}>
          <h2 className="eyebrow">페이지 {pages.length}</h2>
          {!viewer && <><label className="ml-auto mr-1"><span className="sr-only">새 페이지 형식</span><select aria-label="새 페이지 형식" value={newFormat} onChange={event => setNewFormat(event.target.value as DocumentFormat)} className="h-8 rounded border border-line bg-surface px-1 text-xs"><option value="markdown">Markdown</option><option value="html">HTML</option></select></label>
          <button type="button" className="btn btn-ghost h-7 px-2" onClick={() => void create(null)}><Plus />새 페이지</button></>}
        </div>
        {loading && <p role="status" className="px-2 py-1 text-xs text-faint">불러오는 중…</p>}
        {!loading && !pages.length ? <p className="empty">아직 페이지가 없습니다.<br />‘새 페이지’로 생각을 적어 보세요.</p>
          : <ul aria-label="페이지 트리">{children(null).map((doc) => row(doc, 0))}</ul>}
      </div>
      <div>
        <button type="button" aria-expanded={!!trash} className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-sm text-muted hover:bg-line/50 hover:text-ink" onClick={() => trash ? setTrash(null) : void loadTrash()}>
          <Trash2 className="size-3.5" />휴지통<ChevronRight className={`ml-auto size-3.5 transition-transform ${trash ? 'rotate-90' : ''}`} />
        </button>
        {trash && (!trash.length ? <p className="px-2 py-2 text-xs text-faint">휴지통이 비어 있습니다.</p> : <ul aria-label="휴지통">{trash.map((doc) => <li key={doc.id} className="flex h-7 items-center gap-1.5 pl-7 pr-1 text-sm text-faint">
          <span className="min-w-0 flex-1 truncate">{doc.icon} {doc.title}</span>
          {!viewer && <button type="button" aria-label={`${doc.title} 복원`} className="grid size-6 place-items-center rounded hover:bg-line hover:text-ink" onClick={() => void restore(doc)}><RotateCcw className="size-3.5" /></button>}
        </li>)}</ul>)}
      </div>
    </aside>

    {/* A link to a page that is gone or out of scope: on a phone the 404 shows above the list. */}
    <div className={`min-w-0 space-y-3 ${selected || selectedId && !loading ? '' : 'max-md:hidden'} max-md:order-first`}>
      {error && <p role="alert" className="alert">{error}</p>}
      {uploadFailure && <p role="alert" className="alert flex items-start gap-2"><span className="min-w-0 flex-1 break-all">{uploadFailure}</span><button type="button" aria-label="업로드 오류 닫기" onClick={() => reportUpload('')}>×</button></p>}
      {!selected ? <div className="card empty py-20">{selectedId && !loading ? '페이지를 찾을 수 없습니다 (404). 휴지통에 있거나 볼 수 있는 범위 밖일 수 있습니다.' : '왼쪽에서 페이지를 고르거나 새 페이지를 만드세요.'}</div>
        : <>{offered && <p role="status" className="alert flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1">저장하지 못한 초안이 이 브라우저에 남아 있습니다 ({formatDateTime(offered.at)}).</span>
          <button type="button" className="btn h-7 px-2 text-xs" onClick={restoreDraft}>초안 복원</button>
          <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={discardDraft}>버리기</button></p>}
        <article className="card min-h-[70dvh]" aria-label={selected.title}>
          <div className="flex h-11 items-center gap-1 border-b border-line px-2 text-sm text-faint md:px-4">
            <button type="button" className={`btn btn-ghost h-8 px-2 ${htmlSelected ? 'xl:hidden' : 'md:hidden'}`} onClick={() => void open(null)}><ArrowLeft />페이지</button>
            <nav aria-label="경로" className="flex min-w-0 flex-1 items-center gap-1 max-md:hidden">
              {ancestors(selected).map((doc) => <span key={doc.id} className="flex min-w-0 items-center gap-1"><button type="button" className="truncate hover:text-ink" onClick={() => void open(doc.id)}>{doc.icon} {doc.title}</button><span>/</span></span>)}
              <span className="truncate text-muted">{selected.title || untitled}</span>
            </nav>
            <button type="button" className="btn btn-ghost h-8 px-2 text-xs" onClick={() => void openVisuals()}>시각화 모음</button>
            <span role="status" aria-live="polite" data-save-status className={`ml-auto shrink-0 text-xs ${status === 'error' || status === 'denied' ? 'text-danger' : ''}`}>
              {saveStatus}
            </span>
            {isSpaceOwner() && <button type="button" className="btn btn-ghost h-8 shrink-0 px-2 text-xs aria-pressed:text-accent-ink" aria-pressed={!!selected.shareToken} title="로그인 없이 볼 수 있는 읽기 전용 링크 (하위 페이지 포함)" onClick={() => void share(selected)}><Globe />공유</button>}
            {isSpaceOwner() && selected.shareToken && <button type="button" className="btn btn-ghost h-8 shrink-0 px-2 text-xs" onClick={() => void copyLink(selected.shareToken!)}><Link />{copied === selected.shareToken ? '복사됨' : '링크 복사'}</button>}
            <button type="button" className="btn btn-ghost h-8 px-2 max-lg:hidden" aria-pressed={wide} title="편집기를 영역 전체 폭으로" onClick={toggleWide}><MoveHorizontal />전체 폭</button>
          </div>
          <div data-editor-measure className={`mx-auto ${htmlSelected ? 'px-3 pb-6 pt-6 md:px-6 md:pt-8' : 'px-5 pb-10 pt-8 md:px-14 md:pt-14'} ${wide ? '' : 'max-w-[920px]'}`}>
            <div className="group/head">
              <button type="button" popoverTarget="icon-picker" aria-label="페이지 아이콘 선택" disabled={viewer} hidden={viewer && !selected.icon}
                className={selected.icon ? 'mb-2 rounded-md p-1 text-[44px] leading-none hover:bg-sunken' : 'btn btn-ghost mb-1 h-7 px-1.5 text-xs opacity-100 md:opacity-0 md:group-hover/head:opacity-100 md:focus-visible:opacity-100'}>
                {selected.icon ?? <><SmilePlus />아이콘 추가</>}
              </button>
              <div ref={iconPicker} id="icon-picker" popover="auto" aria-label="아이콘" className="m-auto w-72 rounded-lg border border-line bg-surface p-2 shadow-pop">
                <div className="grid grid-cols-6 gap-1">{emojis.map((emoji) => <button key={emoji} type="button" aria-label={`아이콘 ${emoji}`} className="grid size-10 place-items-center rounded-md text-xl hover:bg-sunken"
                  onClick={() => { edit(selected.id, { icon: emoji }); iconPicker.current?.hidePopover(); }}>{emoji}</button>)}</div>
                {selected.icon && <button type="button" className="btn btn-ghost mt-1 w-full" onClick={() => { edit(selected.id, { icon: null }); iconPicker.current?.hidePopover(); }}>아이콘 제거</button>}
              </div>
              <label className="sr-only" htmlFor="document-title">제목</label>
              <input id="document-title" ref={titleInput} value={selected.title} placeholder={untitled} maxLength={200} autoComplete="off" readOnly={viewer}
                className="w-full bg-transparent text-[30px] font-bold leading-10 tracking-tight outline-none placeholder:text-line-strong md:text-[36px] md:leading-[44px]"
                onChange={(event) => edit(selected.id, { title: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  const first = document.querySelector<HTMLElement>('[data-row] textarea, [data-row] .cursor-text');
                  if (first instanceof HTMLTextAreaElement) first.focus(); else first?.click();
                }} />
            </div>
            <div className="mt-4 md:ml-0">
              {viewer ? <FileToken value={token}><ReadOnlyBody format={selected.format} body={selected.body} database={(id) => <DatabaseTable databaseId={id} {...pageDatabases} />} /></FileToken>
                : selected.format === 'html'
                ? <HtmlDocument key={`${selected.id}-${restored}`} body={selected.body} onChange={body => edit(selected.id, { body })} />
                : <FileToken value={token}><BlockEditor key={`${selected.id}-${restored}`} initial={selected.body} issues={issues} onChange={(body) => edit(selected.id, { body })} onMention={(issueId) => void mention(issueId)} onUpload={(file) => startUpload(selected.id, file, headers)} database={pageDatabases} /></FileToken>}
            </div>
            {children(selected.id).length > 0 && <ul aria-label="하위 페이지" className="mb-6 space-y-0.5">{children(selected.id).map((doc) => <li key={doc.id}>
              <button type="button" className="flex items-center gap-2 rounded-md px-1 py-1 text-[15px] underline decoration-line-strong underline-offset-4 hover:bg-sunken" onClick={() => void open(doc.id)}>
                <span>{doc.icon ?? <FileText className="size-4 text-faint" />}</span>{doc.title}</button></li>)}</ul>}
            <section aria-label="연결된 할 일" className="border-t border-line pt-4">
              <h2 className="eyebrow mb-2">연결된 할 일 {linked.length}</h2>
              {linked.length ? <ul className="space-y-1">{linked.map((issue) => <li key={issue.id}>
                <a href={`#issue-${issue.id}`} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-sunken">
                  <span className={`badge ${issue.status === 'done' ? 'bg-accent-soft text-accent-ink' : ''}`}>{statusLabels[issue.status]}</span>
                  <span className={`min-w-0 truncate ${issue.status === 'done' ? 'text-faint line-through' : ''}`}>{issue.title}</span>
                </a></li>)}</ul>
                : <p className="text-xs text-faint">{viewer ? '연결된 할 일이 없습니다.' : '본문에서 ‘@’를 입력하거나 ‘/할 일 언급’으로 할 일을 연결하세요.'}</p>}
            </section>
          </div>
        </article></>}
    </div>
    {selected && rowId && !loading && <RowDrawer row={openRowDoc} full={full} token={token} issues={issues} status={saveStatus}
      onEdit={(changes) => openRowDoc && edit(openRowDoc.id, changes)} onMention={(issueId) => openRowDoc && void mention(issueId, openRowDoc.id)} onUpload={(file) => startUpload(openRowDoc!.id, file, headers)}
      database={rowDatabases} onClose={() => void closeRow()} onToggleFull={() => setFull(!full)}
      properties={openRowDoc?.databaseId && <RowProperties key={openRowDoc.id} databaseId={openRowDoc.databaseId} rowId={openRowDoc.id} auth={{ headers }}
        onChange={viewer ? undefined : (propertyId, value) => editValue(openRowDoc.databaseId!, openRowDoc.id, propertyId, value)}
        onPresence={(live) => {
          if (live) { if (goneRow.current === openRowDoc.id) goneRow.current = null; return; }
          goneRow.current = openRowDoc.id;
          if (unsavedCells(openRowDoc.databaseId!).some((cell) => cell.rowId === openRowDoc.id)) setError('행이 삭제되어 저장하지 못한 속성 값이 있습니다. 행을 복구하면 다시 보입니다.');
          void closeRow();
        }} />} />}
  </section>;
}

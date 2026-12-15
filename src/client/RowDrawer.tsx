import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { Maximize2, Minimize2, X } from 'lucide-react';
import type { Document, Issue } from '../contracts/items.js';
import { BlockEditor, type DatabaseContext } from './BlockEditor.js';
import { HtmlDocument } from './HtmlDocument.js';
import { ReadOnlyBody } from './PublicShare.js';
import { isViewer } from './space.js';
import { DatabaseTable } from './DatabaseTable.js';
import { FileToken, type Upload } from './files.js';

type Props = {
  /** The row's own document, or null when the link points at nothing this owner can open. */
  row: Document | null;
  full: boolean;
  token: string;
  issues: Issue[];
  status: ReactNode;
  properties?: ReactNode;
  database?: DatabaseContext;
  onEdit: (changes: Partial<Pick<Document, 'title' | 'body'>>) => void;
  onMention: (issueId: string) => void;
  onUpload: (file: File) => Upload;
  onClose: () => void;
  onToggleFull: () => void;
};

/**
 * A database row's document beside its table (or over the whole content area when `full`). It owns no saving:
 * every edit goes through the workspace's one save queue, the same one the host page uses.
 */
export function RowDrawer({ row, full, token, issues, status, properties, database, onEdit, onMention, onUpload, onClose, onToggleFull }: Props) {
  const panel = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Focus moves in on open and on every row switch, so keyboard users land in the panel they asked for.
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, [row?.id]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Editors, menus and pickers that use Escape themselves mark it handled; an open popover closes first.
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || openPopover()) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return <aside ref={panel} tabIndex={-1} aria-label={row ? `행 문서: ${row.title}` : '행 문서'} data-row-drawer={full ? 'full' : 'side'}
    className={`fixed inset-0 z-40 flex flex-col bg-surface outline-none ${full ? 'md:left-[208px] md:top-12' : 'md:inset-auto md:bottom-0 md:right-0 md:top-12 md:w-[min(640px,55vw)] md:border-l md:border-line md:shadow-pop'}`}>
    <div className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-2 text-sm text-faint">
      <button type="button" className="btn btn-ghost h-8 px-2" aria-label="행 문서 닫기" title="닫기 (Esc)" onClick={onClose}><X /></button>
      <button type="button" className="btn btn-ghost h-8 px-2 text-xs max-md:hidden" aria-pressed={full} onClick={onToggleFull}>
        {full ? <><Minimize2 />옆 패널로</> : <><Maximize2 />전체 화면</>}
      </button>
      <span className="ml-auto shrink-0 text-xs">{status}</span>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {!row ? <p className="empty py-20">행 문서를 찾을 수 없습니다. 삭제되었거나 이 표의 행이 아닙니다.</p>
        : <div className={`mx-auto px-5 pb-10 pt-6 md:px-10 ${full ? 'max-w-[920px] md:pt-12' : ''}`}>
          {row.icon && <p aria-hidden className="mb-2 text-[40px] leading-none">{row.icon}</p>}
          <label className="sr-only" htmlFor="row-title">행 제목</label>
          <input id="row-title" value={row.title} placeholder="제목 없음" maxLength={200} autoComplete="off" readOnly={isViewer()}
            className="w-full bg-transparent text-[26px] font-bold leading-9 tracking-tight outline-none placeholder:text-line-strong md:text-[30px] md:leading-10"
            onChange={(event) => onEdit({ title: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              const first = panel.current?.querySelector<HTMLElement>('[data-row] textarea, [data-row] .cursor-text');
              if (first instanceof HTMLTextAreaElement) first.focus(); else first?.click();
            }} />
          {properties}
          <div className="mt-4">
            {isViewer() ? <FileToken value={token}><ReadOnlyBody format={row.format} body={row.body} database={(id) => <DatabaseTable databaseId={id} {...database} />} /></FileToken>
              : row.format === 'html'
              ? <HtmlDocument key={row.id} body={row.body} onChange={(body) => onEdit({ body })} />
              : <FileToken value={token}><BlockEditor key={row.id} initial={row.body} issues={issues} onChange={(body) => onEdit({ body })} onMention={onMention} onUpload={onUpload} database={database} /></FileToken>}
          </div>
        </div>}
    </div>
  </aside>;
}

function openPopover() {
  try { return !!document.querySelector(':popover-open'); } catch { return false; } // jsdom has no :popover-open
}

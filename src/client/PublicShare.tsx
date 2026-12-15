import { type ReactNode, useEffect, useState } from 'react';
import type { DocumentFormat, SharedDocument } from '../contracts/items.js';
import { Inline, spacing, Table, typography } from './BlockEditor.js';
import { parseMarkdown } from './blocks.js';
import type { Block } from './blocks.js';
import { SharedFiles } from './files.js';
import { buildHtmlPreview } from './html-document.js';
import { DatabaseTable } from './DatabaseTable.js';
import { RowProperties } from './RowProperties.js';

/** The anonymous view behind `/s/:token[/:docId]`. Plain links and full page loads: nothing here can write. */
export function PublicShare() {
  const [, , token = '', docId] = location.pathname.split('/');
  const [page, setPage] = useState<SharedDocument | null | undefined>(undefined);
  useEffect(() => {
    void fetch(`/api/share/${token}${docId ? `/${docId}` : ''}`)
      .then(async (response) => setPage(response.ok ? await response.json() : null), () => setPage(null));
  }, []);
  useEffect(() => { if (page) document.title = page.title; }, [page]);
  if (!page) return <main className="grid min-h-dvh place-items-center px-4 text-sm text-muted">
    <p role="status">{page === null ? '공유가 해제되었거나 없는 페이지입니다.' : '불러오는 중…'}</p>
  </main>;

  const href = (id: string) => id === page.rootId ? `/s/${token}` : `/s/${token}/${id}`;
  return <main className="mx-auto max-w-[920px] px-5 pb-16 pt-8 md:px-14 md:pt-14">
    {page.path.length > 0 && <nav aria-label="경로" className="mb-4 flex flex-wrap gap-1 text-sm text-faint">
      {page.path.map((item) => <span key={item.id} className="flex gap-1"><a href={href(item.id)} className="hover:text-ink">{item.icon} {item.title}</a><span aria-hidden>/</span></span>)}
    </nav>}
    {page.icon && <p aria-hidden className="mb-2 text-[44px] leading-none">{page.icon}</p>}
    <h1 className="text-[30px] font-bold leading-10 tracking-tight md:text-[36px] md:leading-[44px]">{page.title}</h1>
    {page.databaseId && <RowProperties databaseId={page.databaseId} rowId={page.id} auth={{ shareToken: token }} />}
    <div className="mt-4">
      <SharedFiles value={`/s/${token}`}><ReadOnlyBody format={page.format} body={page.body}
        // A row opens as its own read-only page inside the link; the server refuses anything outside it.
        database={(id) => <DatabaseTable databaseId={id} shareToken={token} onOpenRow={(rowId) => { location.href = `/s/${token}/${rowId}`; }} />} /></SharedFiles>
    </div>
    {page.children.length > 0 && <ul aria-label="하위 페이지" className="mt-8 space-y-1 border-t border-line pt-4">
      {page.children.map((child) => <li key={child.id}><a href={href(child.id)} className="text-[15px] underline decoration-line-strong underline-offset-4">{child.icon} {child.title}</a></li>)}
    </ul>}
  </main>;
}

/** A page body with nothing to edit: the public link's view, and a viewer member's (YG-139). */
export function ReadOnlyBody({ format, body, database }: { format: DocumentFormat; body: string; database: (id: string) => ReactNode }) {
  if (format === 'html') return <iframe title="HTML 문서 읽기" sandbox="" srcDoc={buildHtmlPreview(body)} className="block h-[75dvh] min-h-96 w-full rounded-md border border-line bg-surface" />;
  let number = 0;
  return <>{parseMarkdown(body).map((b, i, all) => {
    number = b.type === 'numbered' ? (all[i - 1]?.type === 'numbered' ? number + 1 : 1) : 0;
    return <div key={b.id} className={`flex items-start whitespace-pre-wrap break-words ${spacing[b.type] ?? ''} ${typography[b.type]}`}><Content b={b} number={number} database={database} /></div>;
  })}</>;
}

function Content({ b, number, database }: { b: Block; number: number; database: (id: string) => ReactNode }) {
  const text = <div className="min-w-0 flex-1"><Inline text={b.text} /></div>;
  switch (b.type) {
    case 'divider': return <hr className="my-3 w-full border-line-strong" />;
    case 'table': return <div className="min-w-0 flex-1 whitespace-normal"><Table text={b.text} /></div>;
    case 'database': return <div className="min-w-0 flex-1 whitespace-normal">{database(b.text)}</div>;
    case 'code': return <pre className="min-w-0 flex-1 overflow-x-auto rounded-md bg-sunken px-4 py-3">{b.text}</pre>;
    case 'quote': return <blockquote className="min-w-0 flex-1 border-l-[3px] border-ink/70 pl-3"><Inline text={b.text} /></blockquote>;
    case 'callout': return <div className="min-w-0 flex-1 rounded-md bg-sunken px-4 py-3"><Inline text={b.text} /></div>;
    case 'bullet': return <><span aria-hidden className="w-6 shrink-0 text-center">•</span>{text}</>;
    case 'numbered': return <><span aria-hidden className="w-6 shrink-0 pr-1 text-right tabular-nums">{number}.</span>{text}</>;
    case 'todo': return <><span className="flex h-7 w-6 shrink-0 items-center"><input type="checkbox" aria-label="완료" checked={!!b.checked} disabled className="size-4" /></span>{text}</>;
    case 'toggle': {
      const [summary = '', ...rest] = b.text.split('\n');
      return <details className="min-w-0 flex-1"><summary><Inline text={summary} /></summary><div className="text-muted"><Inline text={rest.join('\n')} /></div></details>;
    }
    default: return text;
  }
}

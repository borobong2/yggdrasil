import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';

// YG-114: `/files/<id>` needs the bearer token, which `<img src>` cannot send, so the bytes are fetched
// here and shown through an object URL. The workspace provides the token.
export const FileToken = createContext('');
/** `/s/<token>` on a public page: files load straight from the share route, which needs no sign-in. */
export const SharedFiles = createContext('');

export type Upload = { markdown: string; done: Promise<boolean> };

// Uploads outlive the editor that started them (page or tab switch), so their state lives outside React.
const inFlight = new Map<string, Promise<boolean>>();
let failure = '';
const listeners = new Set<() => void>();
export function reportUpload(message: string) { failure = message; listeners.forEach((notify) => notify()); }
export const useUploadFailure = () => useSyncExternalStore((notify) => { listeners.add(notify); return () => void listeners.delete(notify); }, () => failure);

/** Picks the file id here, so the markdown reference (images inline, others as a link) exists before the upload answers. */
export function startUpload(documentId: string, file: File, headers: Record<string, string>): Upload {
  const id = crypto.randomUUID();
  const path = `/files/${id}`;
  const form = new FormData();
  form.set('id', id);
  form.set('file', file);
  const done = (async () => {
    const response = await fetch(`/api/documents/${documentId}/files`, { method: 'POST', headers, body: form }).catch(() => null);
    if (response?.ok) return true;
    const reason = (await response?.json().catch(() => null))?.error;
    reportUpload(`파일을 올리지 못했습니다. ${file.name}${reason ? ` (${reason})` : ''} 본문에 참조가 남아 있으면 지워 주세요.`);
    return false;
  })();
  inFlight.set(path, done);
  void done.finally(() => inFlight.delete(path));
  return { markdown: `${file.type.startsWith('image/') ? '!' : ''}[${file.name.replace(/[[\]\r\n]/g, ' ').trim() || 'file'}](${path})`, done };
}

async function fileUrl(path: string, token: string) {
  await inFlight.get(path);
  const response = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!response.ok) throw new Error(String(response.status));
  return URL.createObjectURL(await response.blob());
}

// ponytail: refetched on every mount (e.g. leaving block edit mode); cache by id if that gets slow.
export function FileImage({ path, alt }: { path: string; alt: string }) {
  const token = useContext(FileToken);
  const shared = useContext(SharedFiles);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let url = '';
    let live = true;
    if (shared) return;
    setSrc(null); setFailed(false);
    fileUrl(path, token).then((next) => { if (live) setSrc(url = next); else URL.revokeObjectURL(next); }, () => { if (live) setFailed(true); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [path, token, shared]);
  if (shared) return <img src={shared + path} alt={alt} className="my-1 max-w-full rounded-md" />;
  if (failed) return <span className="text-sm text-danger">이미지를 불러오지 못했습니다: {alt}</span>;
  return src ? <img src={src} alt={alt} className="my-1 max-w-full rounded-md" /> : <span className="text-sm text-faint">{alt} 불러오는 중…</span>;
}

export function FileLink({ path, name }: { path: string; name: string }) {
  const token = useContext(FileToken);
  const shared = useContext(SharedFiles);
  const [failed, setFailed] = useState(false);
  async function download() {
    try {
      const url = await fileUrl(path, token);
      const link = document.createElement('a');
      link.href = url; link.download = name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setFailed(false);
    } catch { setFailed(true); }
  }
  if (shared) return <a href={shared + path} download={name} className="text-accent-ink underline decoration-line-strong underline-offset-2">{name}</a>;
  return <button type="button" className="text-accent-ink underline decoration-line-strong underline-offset-2" onClick={() => void download()}>{name}{failed && <span className="text-danger"> (불러오지 못했습니다)</span>}</button>;
}

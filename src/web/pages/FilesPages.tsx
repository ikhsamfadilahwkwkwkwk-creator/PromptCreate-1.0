import { useCallback, useRef, useState } from 'react';
import { api, messageOf } from '../api';
import { FileCard } from '../components/FileCard';
import { Empty, ErrorBanner } from '../components/ui';
import { formatBytes } from '../format';
import { useLoad } from '../hooks';

interface UploadLine {
  name: string;
  state: 'uploading' | 'done' | 'error';
  message: string;
}

export function InboxPage({ onOpenRules }: { onOpenRules: () => void }) {
  const loadInbox = useCallback(() => api.files.list({ status: 'inbox' }), []);
  const inbox = useLoad(loadInbox);
  const folders = useLoad(api.files.folders);
  const dupes = useLoad(api.files.duplicates);
  const [lines, setLines] = useState<UploadLine[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const refresh = useCallback(() => {
    void inbox.reload();
    void folders.reload();
    void dupes.reload();
  }, [inbox, folders, dupes]);

  const upload = async (files: FileList | File[]): Promise<void> => {
    for (const file of Array.from(files)) {
      setLines((l) => [...l, { name: file.name, state: 'uploading', message: 'Uploading…' }]);
      try {
        const result = await api.files.upload(file);
        const dupNote = result.duplicates.length > 0 ? ` Duplicate of ${result.duplicates.map((d) => d.name).join(', ')}.` : '';
        const warn = result.file.inspectStatus === 'corrupt' ? ' Stored, but the zip looks corrupt.' : '';
        setLines((l) => l.map((x) => (x.name === file.name && x.state === 'uploading' ? { ...x, state: 'done', message: `Added.${dupNote}${warn}` } : x)));
      } catch (e) {
        setLines((l) => l.map((x) => (x.name === file.name && x.state === 'uploading' ? { ...x, state: 'error', message: messageOf(e) } : x)));
      }
    }
    refresh();
  };

  const files = inbox.data ?? [];
  const folderNames = (folders.data ?? []).map((f) => f.folder);

  return (
    <div className="space-y-4">
      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => { setDragging(false); }}
        onDrop={(e) => { e.preventDefault(); setDragging(false); void upload(e.dataTransfer.files); }}
        className={`rounded-lg border-2 border-dashed p-8 text-center ${dragging ? 'border-indigo-500 bg-indigo-50' : 'border-slate-300 bg-white'}`}
      >
        <p className="font-medium">Drop .zip archives, scripts or project files here</p>
        <p className="mt-1 text-sm text-slate-500">They are copied into your local vault and inspected without being extracted.</p>
        <button type="button" className="btn btn-primary mt-3" onClick={() => input.current?.click()}>Choose files…</button>
        <input ref={input} type="file" multiple className="hidden" aria-label="Choose files" onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ''; }} />
      </div>

      {lines.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {lines.slice(-8).map((l, i) => (
            <li key={`${l.name}-${i}`} className={l.state === 'error' ? 'text-red-700' : l.state === 'done' ? 'text-emerald-700' : 'text-slate-500'}>
              {l.name}: {l.message}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Inbox <span className="text-sm font-normal text-slate-500">({files.length} · {formatBytes(files.reduce((n, f) => n + f.size, 0))})</span></h2>
        <button type="button" className="btn" onClick={onOpenRules}>Auto-tidy rules →</button>
      </div>
      <ErrorBanner message={inbox.error} />
      {inbox.loading ? <p className="text-sm text-slate-500">Loading…</p> : null}
      {!inbox.loading && files.length === 0 ? <Empty>Inbox is empty. Nothing to tidy 🎉</Empty> : null}
      <ul className="space-y-3">{files.map((f) => <FileCard key={f.id} file={f} folders={folderNames} onChanged={refresh} />)}</ul>

      {(dupes.data ?? []).length > 0 ? (
        <section>
          <h2 className="mb-2 text-lg font-semibold">Duplicates (same SHA-256)</h2>
          <ul className="space-y-2">
            {(dupes.data ?? []).map((g) => (
              <li key={g.sha256} className="card text-sm">
                <p className="font-mono text-xs text-slate-400">{g.sha256.slice(0, 16)}… · {formatBytes(g.size)}</p>
                <ul className="mt-1 list-disc pl-5">{g.files.map((f) => <li key={f.id}>{f.name} <span className="text-slate-500">({f.status === 'inbox' ? 'inbox' : `/${f.folder}`})</span></li>)}</ul>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

export function LibraryPage() {
  const folders = useLoad(api.files.folders);
  const [selected, setSelected] = useState<string | null>(null);
  const names = (folders.data ?? []).map((f) => f.folder);
  const active = selected ?? names[0] ?? null;
  const loadFiles = useCallback(() => api.files.list(active === null ? { status: 'filed' } : { status: 'filed', folder: active }), [active]);
  const files = useLoad(loadFiles);
  const refresh = useCallback(() => { void files.reload(); void folders.reload(); }, [files, folders]);

  if (!folders.loading && names.length === 0) {
    return <Empty>No organized files yet. Move files out of the Inbox, or let auto-tidy rules file them for you.</Empty>;
  }
  return (
    <div className="grid gap-4 md:grid-cols-[240px_1fr]">
      <ErrorBanner message={folders.error} />
      <nav aria-label="Folders">
        <ul className="space-y-1">
          {(folders.data ?? []).map((f) => (
            <li key={f.folder}>
              <button type="button" onClick={() => { setSelected(f.folder); }} className={`flex w-full justify-between rounded-md px-3 py-2 text-left text-sm hover:bg-slate-100 ${f.folder === active ? 'bg-indigo-50 font-medium text-indigo-700' : ''}`}>
                <span className="truncate">📁 {f.folder === '' ? '(library root)' : f.folder}</span><span className="text-slate-500">{f.count}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div>
        <ErrorBanner message={files.error} />
        <ul className="space-y-3">{(files.data ?? []).map((f) => <FileCard key={f.id} file={f} folders={names} onChanged={refresh} />)}</ul>
      </div>
    </div>
  );
}

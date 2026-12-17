import { useEffect, useState } from 'react';
import type { FileRecord, ZipEntry } from '../../shared/schemas';
import { api, messageOf } from '../api';
import { formatBytes, parseList } from '../format';
import { ErrorBanner, Modal, Tags } from './ui';

interface Props {
  file: FileRecord;
  folders: readonly string[];
  onChanged: () => void;
}

type Dialog = 'edit' | 'move' | 'peek' | null;

export function FileCard({ file, folders, onChanged }: Props) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    try {
      setError(null);
      await action();
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    }
  };

  return (
    <li className="card">
      <ErrorBanner message={error} onClose={() => { setError(null); }} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium" title={file.name}>{file.name}</p>
          <p className="mt-0.5 text-xs text-slate-500">
            {formatBytes(file.size)} · {file.kind}
            {file.status === 'filed' ? ` · /${file.folder}` : ' · inbox'}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {file.projectTypes.map((p) => (
              <span key={p.type} className="badge bg-emerald-50 text-emerald-700" title={`Detected from ${p.marker}`}>{p.type}</span>
            ))}
            {file.duplicateCount > 0 ? (
              <span className="badge bg-amber-100 text-amber-800" title="Identical SHA-256 to another file">
                duplicate ×{file.duplicateCount + 1}
              </span>
            ) : null}
            {file.inspectStatus === 'corrupt' || file.inspectStatus === 'unreadable' ? (
              <span className="badge bg-red-100 text-red-700" title={file.inspectError ?? ''}>
                {file.inspectStatus === 'corrupt' ? 'corrupt zip' : 'unreadable'}
              </span>
            ) : null}
            {file.unsafeEntryCount > 0 ? (
              <span className="badge bg-red-100 text-red-700" title="Entries with ../ or absolute paths">
                {file.unsafeEntryCount} unsafe path(s)
              </span>
            ) : null}
            <Tags tags={file.tags} />
          </div>
          {file.notes !== '' ? <p className="mt-2 text-sm text-slate-600">{file.notes}</p> : null}
          {file.inspectError !== null ? <p className="mt-1 text-xs text-red-600">{file.inspectError}</p> : null}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {file.kind === 'zip' ? (
            <button type="button" className="btn" onClick={() => { setDialog('peek'); }}>Peek ({file.entryCount})</button>
          ) : null}
          <button type="button" className="btn" onClick={() => { setDialog('edit'); }}>Edit</button>
          <button type="button" className="btn" onClick={() => { setDialog('move'); }}>Move</button>
          <a className="btn" href={api.files.downloadUrl(file.id)} download>Download</a>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              if (window.confirm(`Move "${file.name}" to the vault trash folder?`)) void run(() => api.files.remove(file.id));
            }}
          >
            Delete
          </button>
        </div>
      </div>
      {dialog === 'edit' ? <EditDialog file={file} onClose={() => { setDialog(null); }} onSaved={() => { setDialog(null); onChanged(); }} /> : null}
      {dialog === 'move' ? <MoveDialog file={file} folders={folders} onClose={() => { setDialog(null); }} onSaved={() => { setDialog(null); onChanged(); }} /> : null}
      {dialog === 'peek' ? <PeekDialog file={file} onClose={() => { setDialog(null); }} onChanged={onChanged} /> : null}
    </li>
  );
}

function EditDialog({ file, onClose, onSaved }: { file: FileRecord; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(file.name);
  const [tags, setTags] = useState(file.tags.join(', '));
  const [notes, setNotes] = useState(file.notes);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.files.update(file.id, { name, tags: parseList(tags), notes });
      onSaved();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  return (
    <Modal title="Rename, tag & notes" onClose={onClose}>
      <ErrorBanner message={error} />
      <div className="space-y-3">
        <div><label className="label" htmlFor="f-name">File name</label><input id="f-name" className="input" value={name} onChange={(e) => { setName(e.target.value); }} /></div>
        <div><label className="label" htmlFor="f-tags">Tags (comma separated)</label><input id="f-tags" className="input" value={tags} onChange={(e) => { setTags(e.target.value); }} /></div>
        <div><label className="label" htmlFor="f-notes">Notes</label><textarea id="f-notes" className="input" rows={3} value={notes} onChange={(e) => { setNotes(e.target.value); }} /></div>
        <div className="flex justify-end gap-2"><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="button" className="btn btn-primary" disabled={busy || name.trim() === ''} onClick={() => void save()}>Save</button></div>
      </div>
    </Modal>
  );
}

function MoveDialog({ file, folders, onClose, onSaved }: { file: FileRecord; folders: readonly string[]; onClose: () => void; onSaved: () => void }) {
  const [folder, setFolder] = useState(file.status === 'filed' ? file.folder : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.files.move(file.id, folder);
      onSaved();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  return (
    <Modal title={`Move "${file.name}"`} onClose={onClose}>
      <ErrorBanner message={error} />
      <label className="label" htmlFor="m-folder">Library folder (created if needed)</label>
      <input id="m-folder" className="input" list="folder-options" placeholder="e.g. Web-Apps or Scripts/Python" value={folder} onChange={(e) => { setFolder(e.target.value); }} />
      <datalist id="folder-options">{folders.map((f) => <option key={f} value={f} />)}</datalist>
      <p className="mt-2 text-xs text-slate-500">Existing files are never overwritten; a name clash gets “(1)”.</p>
      <div className="mt-4 flex justify-end gap-2"><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>Move</button></div>
    </Modal>
  );
}

function PeekDialog({ file, onClose, onChanged }: { file: FileRecord; onClose: () => void; onChanged: () => void }) {
  const [entries, setEntries] = useState<ZipEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  useEffect(() => {
    let cancelled = false;
    api.files.entries(file.id).then(
      (result) => {
        if (!cancelled) setEntries(result);
      },
      (e: unknown) => {
        if (!cancelled) setError(messageOf(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [file.id]);
  const shown = (entries ?? []).filter((e) => e.path.toLowerCase().includes(filter.toLowerCase()));
  const reinspect = async (): Promise<void> => {
    try {
      await api.files.reinspect(file.id);
      setEntries(await api.files.entries(file.id));
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    }
  };
  return (
    <Modal title={`Inside ${file.name}`} onClose={onClose} wide>
      <p className="mb-3 text-xs text-slate-500">Listed from the archive index. Nothing is extracted to disk.</p>
      <ErrorBanner message={error} />
      {file.inspectError !== null ? <ErrorBanner message={file.inspectError} /> : null}
      <div className="mb-3 flex gap-2">
        <input className="input" placeholder="Filter files…" value={filter} onChange={(e) => { setFilter(e.target.value); }} aria-label="Filter entries" />
        <button type="button" className="btn" onClick={() => void reinspect()}>Re-scan</button>
      </div>
      {entries === null ? <p className="text-sm text-slate-500">Loading…</p> : (
        <ul className="max-h-96 divide-y divide-slate-100 overflow-auto rounded border border-slate-200 font-mono text-xs">
          {shown.slice(0, 1000).map((e, i) => (
            <li key={`${e.path}-${i}`} className={`flex justify-between gap-3 px-2 py-1 ${e.unsafe ? 'bg-red-50 text-red-700' : ''}`}>
              <span className="break-all">{e.path}{e.unsafe ? '  ⚠ unsafe path' : ''}</span>
              <span className="shrink-0 text-slate-400">{e.isDirectory ? '' : formatBytes(e.size)}</span>
            </li>
          ))}
          {shown.length === 0 ? <li className="px-2 py-3 text-slate-500">No entries.</li> : null}
        </ul>
      )}
      {file.entryCount > (entries?.length ?? 0) && filter === '' && entries !== null ? <p className="mt-2 text-xs text-slate-500">Showing {entries.length} of {file.entryCount} entries.</p> : null}
      {shown.length > 1000 ? <p className="mt-2 text-xs text-slate-500">Showing the first 1000 matches; refine the filter.</p> : null}
    </Modal>
  );
}

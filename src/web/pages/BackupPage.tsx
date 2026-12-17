import { useState } from 'react';
import type { ExportResult, ImportResult } from '../../shared/schemas';
import { api, messageOf } from '../api';
import { ErrorBanner } from '../components/ui';

export function BackupPage() {
  const [name, setName] = useState('');
  const [dir, setDir] = useState('');
  const [exported, setExported] = useState<ExportResult | null>(null);
  const [imported, setImported] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try { await action(); } catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2"><ErrorBanner message={error} onClose={() => { setError(null); }} /></div>
      <section className="card space-y-3">
        <h2 className="text-lg font-semibold">Export vault</h2>
        <p className="text-sm text-slate-600">Creates a clean folder with <code>vault.json</code> (all prompts, every version, tags, files, rules) plus readable copies of your prompts, code and files.</p>
        <div><label className="label" htmlFor="b-name">Folder name (optional)</label><input id="b-name" className="input" placeholder="my-backup" value={name} onChange={(e) => { setName(e.target.value); }} /></div>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(async () => { setExported(await api.backup.export(name.trim() || undefined)); })}>Export now</button>
        {exported ? (
          <div className="rounded-md bg-emerald-50 p-3 text-sm" role="status">
            <p className="font-medium text-emerald-800">Exported {exported.prompts} prompts, {exported.files} files, {exported.rules} rules.</p>
            <p className="mt-1 break-all font-mono text-xs">{exported.dir}</p>
            {exported.warnings.map((w) => <p key={w} className="mt-1 text-amber-700">⚠ {w}</p>)}
          </div>
        ) : null}
      </section>
      <section className="card space-y-3">
        <h2 className="text-lg font-semibold">Import backup</h2>
        <p className="text-sm text-slate-600">Merges an export into this vault. Safe to repeat: anything already present is skipped, and nothing is overwritten.</p>
        <div><label className="label" htmlFor="b-dir">Absolute path to an export folder</label><input id="b-dir" className="input" placeholder="/home/me/.promptcrate/exports/my-backup" value={dir} onChange={(e) => { setDir(e.target.value); }} /></div>
        <button type="button" className="btn btn-primary" disabled={busy || dir.trim() === ''} onClick={() => void run(async () => { setImported(await api.backup.import(dir.trim())); })}>Import</button>
        {imported ? (
          <div className="rounded-md bg-emerald-50 p-3 text-sm" role="status">
            <p className="font-medium text-emerald-800">Prompts: {imported.promptsAdded} added, {imported.promptsSkipped} skipped · Files: {imported.filesAdded} added, {imported.filesSkipped} skipped · Rules: {imported.rulesAdded} added</p>
            {imported.warnings.map((w) => <p key={w} className="mt-1 text-amber-700">⚠ {w}</p>)}
          </div>
        ) : null}
      </section>
    </div>
  );
}

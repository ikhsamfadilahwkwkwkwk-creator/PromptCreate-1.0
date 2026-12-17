import { useState } from 'react';
import type { RuleApplyResult, RulePlan } from '../../shared/schemas';
import { api, messageOf } from '../api';
import { Empty, ErrorBanner } from '../components/ui';
import { parseList } from '../format';
import { useLoad } from '../hooks';

interface RuleForm {
  name: string;
  extensions: string;
  nameContains: string;
  zipContains: string;
  projectTypes: string;
  addTags: string;
  moveToFolder: string;
}
const BLANK: RuleForm = { name: '', extensions: '', nameContains: '', zipContains: '', projectTypes: '', addTags: '', moveToFolder: '' };

export function RulesPage() {
  const rules = useLoad(api.rules.list);
  const [form, setForm] = useState<RuleForm>(BLANK);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<RulePlan | null>(null);
  const [result, setResult] = useState<RuleApplyResult | null>(null);
  const [scope, setScope] = useState<'inbox' | 'all'>('inbox');
  const [busy, setBusy] = useState(false);

  const set = (key: keyof RuleForm, value: string): void => { setForm((f) => ({ ...f, [key]: value })); };
  const guard = async (action: () => Promise<void>): Promise<void> => {
    setError(null);
    setBusy(true);
    try { await action(); } catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  };

  const create = (): Promise<void> => guard(async () => {
    await api.rules.create({
      name: form.name,
      conditions: { extensions: parseList(form.extensions), nameContains: form.nameContains, zipContains: parseList(form.zipContains), projectTypes: parseList(form.projectTypes) },
      actions: { addTags: parseList(form.addTags), moveToFolder: form.moveToFolder },
    });
    setForm(BLANK);
    setPlan(null);
    await rules.reload();
  });

  const preview = (): Promise<void> => guard(async () => { setResult(null); setPlan(await api.rules.preview(scope)); });
  const apply = (): Promise<void> => guard(async () => {
    if (!plan || plan.items.length === 0) return;
    if (!window.confirm(`Apply changes to ${plan.items.length} file(s)? Files are moved, never overwritten.`)) return;
    setResult(await api.rules.apply(scope));
    setPlan(null);
  });

  const list = rules.data ?? [];
  const move = (index: number, delta: number): Promise<void> => guard(async () => {
    const ids = list.map((r) => r.id);
    const target = index + delta;
    const a = ids[index];
    const b = ids[target];
    if (a === undefined || b === undefined) return;
    ids[index] = b;
    ids[target] = a;
    await api.rules.reorder(ids);
    setPlan(null);
    await rules.reload();
  });

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="space-y-3">
        <ErrorBanner message={error ?? rules.error} onClose={() => { setError(null); }} />
        <h2 className="text-lg font-semibold">Rules <span className="text-sm font-normal text-slate-500">(top rule wins when several move a file)</span></h2>
        {list.length === 0 && !rules.loading ? <Empty>No rules yet. Example: files ending in “py” → tag “python”.</Empty> : null}
        <ul className="space-y-2">
          {list.map((r, i) => (
            <li key={r.id} className="card text-sm">
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 font-medium">
                  <input type="checkbox" checked={r.enabled} onChange={(e) => void guard(async () => { await api.rules.update(r.id, { enabled: e.target.checked }); setPlan(null); await rules.reload(); })} />
                  {r.name}
                </label>
                <span className="flex gap-1">
                  <button type="button" className="btn" disabled={i === 0 || busy} onClick={() => void move(i, -1)} aria-label="Move up">↑</button>
                  <button type="button" className="btn" disabled={i === list.length - 1 || busy} onClick={() => void move(i, 1)} aria-label="Move down">↓</button>
                  <button type="button" className="btn btn-danger" onClick={() => void guard(async () => { await api.rules.remove(r.id); setPlan(null); await rules.reload(); })}>Delete</button>
                </span>
              </div>
              <p className="mt-1 text-slate-600">
                When {[r.conditions.extensions.length ? `extension is ${r.conditions.extensions.join('/')}` : '', r.conditions.nameContains ? `name contains “${r.conditions.nameContains}”` : '', r.conditions.zipContains.length ? `zip contains ${r.conditions.zipContains.join(' or ')}` : '', r.conditions.projectTypes.length ? `project is ${r.conditions.projectTypes.join(' or ')}` : ''].filter(Boolean).join(' and ')}
                {' → '}
                {[r.actions.addTags.length ? `tag ${r.actions.addTags.map((t) => `#${t}`).join(' ')}` : '', r.actions.moveToFolder ? `move to /${r.actions.moveToFolder}` : ''].filter(Boolean).join(', ')}
              </p>
            </li>
          ))}
        </ul>

        <div className="card space-y-3">
          <h3 className="font-semibold">New rule</h3>
          <div><label className="label" htmlFor="r-name">Name</label><input id="r-name" className="input" value={form.name} onChange={(e) => { set('name', e.target.value); }} /></div>
          <p className="text-xs text-slate-500">Conditions: fill at least one. All filled conditions must match; lists match any entry.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="r-ext">Extensions</label><input id="r-ext" className="input" placeholder="py, pyw" value={form.extensions} onChange={(e) => { set('extensions', e.target.value); }} /></div>
            <div><label className="label" htmlFor="r-name-c">Name contains</label><input id="r-name-c" className="input" value={form.nameContains} onChange={(e) => { set('nameContains', e.target.value); }} /></div>
            <div><label className="label" htmlFor="r-zip">Zip contains</label><input id="r-zip" className="input" placeholder="index.html" value={form.zipContains} onChange={(e) => { set('zipContains', e.target.value); }} /></div>
            <div><label className="label" htmlFor="r-proj">Project type</label><input id="r-proj" className="input" placeholder="Node.js, Python" value={form.projectTypes} onChange={(e) => { set('projectTypes', e.target.value); }} /></div>
          </div>
          <p className="text-xs text-slate-500">Actions: fill at least one.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="r-tags">Add tags</label><input id="r-tags" className="input" placeholder="python, script" value={form.addTags} onChange={(e) => { set('addTags', e.target.value); }} /></div>
            <div><label className="label" htmlFor="r-folder">Move to folder</label><input id="r-folder" className="input" placeholder="/Web-Apps" value={form.moveToFolder} onChange={(e) => { set('moveToFolder', e.target.value); }} /></div>
          </div>
          <button type="button" className="btn btn-primary" disabled={busy || form.name.trim() === ''} onClick={() => void create()}>Add rule</button>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Preview &amp; apply</h2>
        <div className="card space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-sm">Check <select className="input !w-auto" value={scope} onChange={(e) => { setScope(e.target.value === 'all' ? 'all' : 'inbox'); setPlan(null); }}><option value="inbox">inbox only</option><option value="all">all files</option></select></label>
            <button type="button" className="btn" disabled={busy} onClick={() => void preview()}>Dry-run preview</button>
            <button type="button" className="btn btn-primary" disabled={busy || !plan || plan.items.length === 0} onClick={() => void apply()}>Apply {plan ? `(${plan.items.length})` : ''}</button>
          </div>
          <p className="text-xs text-slate-500">The preview changes nothing. Apply is only enabled after a preview, and it re-checks everything at the moment it runs.</p>
        </div>
        {plan ? (
          plan.items.length === 0 ? <Empty>Nothing to do: no enabled rule changes any file.</Empty> : (
            <ul className="space-y-2">
              {plan.items.map((i) => (
                <li key={i.fileId} className="card text-sm">
                  <p className="font-medium">{i.fileName}</p>
                  <p className="text-xs text-slate-500">via {i.matchedRules.join(', ')}</p>
                  {i.tagsToAdd.length > 0 ? <p>＋ tags: {i.tagsToAdd.map((t) => `#${t}`).join(' ')}</p> : null}
                  {i.move ? <p>➜ move {i.move.fromFolder} → /{i.move.toFolder}/{i.move.toName}</p> : null}
                  {i.warnings.map((w) => <p key={w} className="text-amber-700">⚠ {w}</p>)}
                </li>
              ))}
            </ul>
          )
        ) : null}
        {result ? (
          <div className="card text-sm" role="status">
            <p className="font-medium text-emerald-700">Applied to {result.applied.length} file(s).</p>
            {result.failed.map((f) => <p key={f.fileId} className="text-red-700">✗ {f.fileName}: {f.error}</p>)}
          </div>
        ) : null}
      </section>
    </div>
  );
}

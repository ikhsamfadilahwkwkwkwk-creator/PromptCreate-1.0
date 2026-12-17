import { useCallback, useEffect, useState } from 'react';
import type { PromptDetail, PromptVersion } from '../../shared/schemas';
import { api, messageOf } from '../api';
import { CopyButton, Empty, ErrorBanner, Tags } from '../components/ui';
import { formatDate, parseList } from '../format';
import { useLoad } from '../hooks';

const PROVIDERS = ['Claude', 'ChatGPT', 'Gemini', 'Copilot', 'Llama', 'Mistral', 'DeepSeek', 'Other'];

interface Form {
  title: string;
  provider: string;
  model: string;
  language: string;
  tags: string;
  notes: string;
  promptText: string;
  code: string;
}

const EMPTY: Form = { title: '', provider: 'Claude', model: '', language: '', tags: '', notes: '', promptText: '', code: '' };

const toForm = (p: PromptDetail | PromptVersion, base: PromptDetail): Form => ({
  title: base.title,
  provider: p.provider,
  model: p.model,
  language: p.language,
  tags: base.tags.join(', '),
  notes: base.notes,
  promptText: 'current' in p ? p.current.promptText : p.promptText,
  code: 'current' in p ? p.current.code : p.code,
});

export function PromptsPage({ selectedId, onSelect }: { selectedId: string | null; onSelect: (id: string | null) => void }) {
  const list = useLoad(api.prompts.list);
  const [detail, setDetail] = useState<PromptDetail | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [viewing, setViewing] = useState<PromptVersion | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (selectedId === null) return;
    api.prompts.get(selectedId).then(
      (d) => {
        if (cancelled) return;
        setDetail(d);
        setForm(toForm(d, d));
        setViewing(null);
        setError(null);
      },
      (e: unknown) => {
        if (!cancelled) setError(messageOf(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  /** Back to a blank "new prompt" editor. */
  const startNew = (): void => {
    setDetail(null);
    setForm(EMPTY);
    setViewing(null);
    setError(null);
    onSelect(null);
  };

  const set = <K extends keyof Form>(key: K, value: Form[K]): void => {
    setForm((f) => ({ ...f, [key]: value }));
  };

  const versionChanged =
    detail !== null &&
    (form.promptText !== detail.current.promptText ||
      form.code !== detail.current.code ||
      form.language !== detail.current.language ||
      form.provider !== detail.current.provider ||
      form.model !== detail.current.model);

  const save = useCallback(async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      const body = { ...form, tags: parseList(form.tags) };
      const saved = detail ? await api.prompts.update(detail.id, body) : await api.prompts.create(body);
      setDetail(saved);
      setForm(toForm(saved, saved));
      setViewing(null);
      onSelect(saved.id);
      await list.reload();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setSaving(false);
    }
  }, [form, detail, onSelect, list]);

  const remove = async (): Promise<void> => {
    if (!detail || !window.confirm(`Delete "${detail.title}" and all ${detail.versions.length} version(s)? This cannot be undone.`)) return;
    try {
      await api.prompts.remove(detail.id);
      startNew();
      await list.reload();
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const openVersion = async (n: number): Promise<void> => {
    if (!detail) return;
    try {
      setViewing(n === detail.currentVersion ? null : await api.prompts.version(detail.id, n));
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const restore = async (n: number): Promise<void> => {
    if (!detail) return;
    try {
      const restored = await api.prompts.restore(detail.id, n);
      setDetail(restored);
      setForm(toForm(restored, restored));
      setViewing(null);
      await list.reload();
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const prompts = (list.data ?? []).filter((p) => `${p.title} ${p.tags.join(' ')} ${p.provider}`.toLowerCase().includes(filter.toLowerCase()));
  const canSave = form.title.trim() !== '' && form.promptText.trim() !== '' && !saving;

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      <aside>
        <div className="mb-2 flex gap-2">
          <input className="input" placeholder="Filter list…" aria-label="Filter prompts" value={filter} onChange={(e) => { setFilter(e.target.value); }} />
          <button type="button" className="btn btn-primary shrink-0" onClick={startNew}>+ New</button>
        </div>
        <ErrorBanner message={list.error} />
        {list.loading ? <p className="text-sm text-slate-500">Loading…</p> : null}
        {!list.loading && prompts.length === 0 ? <Empty>No prompts yet. Save your first prompt and its generated code.</Empty> : null}
        <ul className="space-y-2">
          {prompts.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => { onSelect(p.id); }} className={`card w-full text-left hover:border-indigo-300 ${p.id === selectedId ? 'border-indigo-500 ring-1 ring-indigo-500' : ''}`}>
                <span className="block truncate font-medium">{p.title}</span>
                <span className="mt-0.5 block truncate text-xs text-slate-500">{p.provider || '—'} {p.model} · v{p.currentVersion}</span>
                <span className="mt-1 block"><Tags tags={p.tags} /></span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <section className="card">
        <ErrorBanner message={error} onClose={() => { setError(null); }} />
        {viewing ? (
          <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
            <p className="font-medium">Viewing old version v{viewing.version} · saved {formatDate(viewing.createdAt)}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className="btn btn-primary" onClick={() => void restore(viewing.version)}>Restore as new version</button>
              <button type="button" className="btn" onClick={() => { setViewing(null); }}>Back to current</button>
            </div>
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2"><label className="label" htmlFor="p-title">Title</label><input id="p-title" className="input" value={form.title} onChange={(e) => { set('title', e.target.value); }} /></div>
          <div><label className="label" htmlFor="p-provider">AI provider</label><input id="p-provider" className="input" list="providers" value={viewing?.provider ?? form.provider} readOnly={viewing !== null} onChange={(e) => { set('provider', e.target.value); }} /><datalist id="providers">{PROVIDERS.map((p) => <option key={p} value={p} />)}</datalist></div>
          <div><label className="label" htmlFor="p-model">Model</label><input id="p-model" className="input" placeholder="e.g. claude-sonnet" value={viewing?.model ?? form.model} readOnly={viewing !== null} onChange={(e) => { set('model', e.target.value); }} /></div>
          <div><label className="label" htmlFor="p-lang">Code language</label><input id="p-lang" className="input" placeholder="typescript, python…" value={viewing?.language ?? form.language} readOnly={viewing !== null} onChange={(e) => { set('language', e.target.value); }} /></div>
          <div><label className="label" htmlFor="p-tags">Tags (comma separated)</label><input id="p-tags" className="input" value={form.tags} onChange={(e) => { set('tags', e.target.value); }} /></div>
          <div className="sm:col-span-2">
            <div className="mb-1 flex items-center justify-between"><label className="label !mb-0" htmlFor="p-prompt">Prompt</label><CopyButton text={viewing?.promptText ?? form.promptText} label="Copy prompt" /></div>
            <textarea id="p-prompt" className="input min-h-32 font-mono" value={viewing?.promptText ?? form.promptText} readOnly={viewing !== null} onChange={(e) => { set('promptText', e.target.value); }} />
          </div>
          <div className="sm:col-span-2">
            <div className="mb-1 flex items-center justify-between"><label className="label !mb-0" htmlFor="p-code">Generated code</label><CopyButton text={viewing?.code ?? form.code} label="Copy code" /></div>
            <textarea id="p-code" className="input min-h-48 font-mono text-xs" spellCheck={false} value={viewing?.code ?? form.code} readOnly={viewing !== null} onChange={(e) => { set('code', e.target.value); }} />
          </div>
          <div className="sm:col-span-2"><label className="label" htmlFor="p-notes">Notes</label><textarea id="p-notes" className="input" rows={2} value={form.notes} onChange={(e) => { set('notes', e.target.value); }} /></div>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-slate-500">
            {detail === null ? 'Saves as v1.' : versionChanged ? `Saves as v${detail.currentVersion + 1}; v${detail.currentVersion} is kept.` : `Current version: v${detail.currentVersion}.`}
          </p>
          <div className="flex gap-2">
            {detail ? <button type="button" className="btn btn-danger" onClick={() => void remove()}>Delete</button> : null}
            <button type="button" className="btn btn-primary" disabled={!canSave || viewing !== null} onClick={() => void save()}>{detail ? 'Save changes' : 'Create prompt'}</button>
          </div>
        </div>

        {detail ? (
          <div className="mt-6 border-t border-slate-200 pt-4">
            <h3 className="mb-2 text-sm font-semibold">Version history</h3>
            <ol className="flex flex-wrap gap-2">
              {detail.versions.map((v) => (
                <li key={v.version}>
                  <button type="button" onClick={() => void openVersion(v.version)} className={`btn ${(viewing?.version ?? detail.currentVersion) === v.version ? 'border-indigo-500 ring-1 ring-indigo-500' : ''}`} title={`${v.provider} ${v.model} · ${formatDate(v.createdAt)}`}>
                    v{v.version}{v.version === detail.currentVersion ? ' (current)' : ''}
                  </button>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
      </section>
    </div>
  );
}

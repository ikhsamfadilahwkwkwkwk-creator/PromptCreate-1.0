import { useState } from 'react';
import type { SearchHit } from '../shared/schemas';
import { useDebounced } from './hooks';
import { BackupPage } from './pages/BackupPage';
import { InboxPage, LibraryPage } from './pages/FilesPages';
import { PromptsPage } from './pages/PromptsPage';
import { RulesPage } from './pages/RulesPage';
import { SearchResults } from './pages/SearchResults';

type View = 'prompts' | 'inbox' | 'library' | 'rules' | 'backup';
const TABS: { id: View; label: string }[] = [
  { id: 'prompts', label: 'Prompts' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'library', label: 'Library' },
  { id: 'rules', label: 'Auto-tidy' },
  { id: 'backup', label: 'Backup' },
];

export function App() {
  const [view, setView] = useState<View>('prompts');
  const [promptId, setPromptId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query.trim(), 200);

  const open = (hit: SearchHit): void => {
    setQuery('');
    if (hit.kind === 'prompt') {
      setPromptId(hit.id);
      setView('prompts');
    } else {
      setView('library');
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-4 pb-16 pt-4">
      <header className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-bold">📦 PromptCrate</h1>
        <input
          type="search"
          className="input max-w-md flex-1"
          placeholder="Search prompts, code, tags, zip contents…"
          aria-label="Search"
          value={query}
          onChange={(e) => { setQuery(e.target.value); }}
        />
      </header>
      <nav className="mb-5 flex gap-1 border-b border-slate-200" aria-label="Sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => { setQuery(''); setView(t.id); }}
            aria-current={view === t.id && debounced === '' ? 'page' : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${view === t.id && debounced === '' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}
          >
            {t.label}
          </button>
        ))}
      </nav>
      <main>
        {debounced !== '' ? <SearchResults query={debounced} onOpen={open} /> : null}
        {debounced === '' && view === 'prompts' ? <PromptsPage selectedId={promptId} onSelect={setPromptId} /> : null}
        {debounced === '' && view === 'inbox' ? <InboxPage onOpenRules={() => { setView('rules'); }} /> : null}
        {debounced === '' && view === 'library' ? <LibraryPage /> : null}
        {debounced === '' && view === 'rules' ? <RulesPage /> : null}
        {debounced === '' && view === 'backup' ? <BackupPage /> : null}
      </main>
    </div>
  );
}

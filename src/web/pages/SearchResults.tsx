import { api } from '../api';
import { Empty, ErrorBanner, Highlight } from '../components/ui';
import { useLoad } from '../hooks';
import { useCallback } from 'react';
import type { SearchHit } from '../../shared/schemas';

export function SearchResults({ query, onOpen }: { query: string; onOpen: (hit: SearchHit) => void }) {
  const load = useCallback(() => api.search(query), [query]);
  const results = useLoad(load);
  const hits = results.data ?? [];
  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Results for “{query}”</h2>
      <ErrorBanner message={results.error} />
      {!results.loading && hits.length === 0 && results.error === null ? <Empty>No matches in prompts, code, tags or zip file lists.</Empty> : null}
      <ul className="space-y-2">
        {hits.map((hit) => (
          <li key={`${hit.kind}-${hit.id}`}>
            <button type="button" className="card w-full text-left hover:border-indigo-300" onClick={() => { onOpen(hit); }}>
              <span className="badge mr-2">{hit.kind === 'prompt' ? 'Prompt' : 'File'}</span>
              <span className="font-medium">{hit.title}</span>
              <span className="mt-1 block text-sm text-slate-600"><Highlight snippet={hit.snippet} /></span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

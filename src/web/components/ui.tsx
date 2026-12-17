import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SNIPPET_END, SNIPPET_START } from '../../shared/schemas';

export function ErrorBanner({ message, onClose }: { message: string | null; onClose?: () => void }) {
  if (message === null) return null;
  return (
    <div role="alert" className="mb-3 flex items-start justify-between gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
      <span>{message}</span>
      {onClose ? (
        <button type="button" className="font-semibold" onClick={onClose} aria-label="Dismiss">
          ×
        </button>
      ) : null}
    </div>
  );
}

export function Modal({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`max-h-[90vh] w-full overflow-auto rounded-lg bg-white p-5 shadow-xl ${wide ? 'max-w-3xl' : 'max-w-md'}`}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button type="button" className="text-2xl leading-none text-slate-400 hover:text-slate-700" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setState('idle');
    }, 1500);
  };
  return (
    <button type="button" className="btn" onClick={() => void copy()} disabled={text === ''}>
      {state === 'copied' ? 'Copied ✓' : state === 'failed' ? 'Copy failed' : label}
    </button>
  );
}

/** Renders a search snippet; matches are marked with control characters, so no HTML is ever injected. */
export function Highlight({ snippet }: { snippet: string }) {
  const parts: ReactNode[] = [];
  let rest = snippet;
  let key = 0;
  while (rest !== '') {
    const start = rest.indexOf(SNIPPET_START);
    if (start === -1) {
      parts.push(rest);
      break;
    }
    const end = rest.indexOf(SNIPPET_END, start);
    if (end === -1) {
      parts.push(rest.replace(SNIPPET_START, ''));
      break;
    }
    parts.push(rest.slice(0, start));
    parts.push(
      <mark key={(key += 1)} className="rounded bg-yellow-200 px-0.5">
        {rest.slice(start + 1, end)}
      </mark>,
    );
    rest = rest.slice(end + 1);
  }
  return <span className="whitespace-pre-wrap break-words">{parts}</span>;
}

export function Tags({ tags }: { tags: readonly string[] }) {
  if (tags.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {tags.map((tag) => (
        <span key={tag} className="badge bg-indigo-50 text-indigo-700">
          #{tag}
        </span>
      ))}
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">{children}</p>;
}

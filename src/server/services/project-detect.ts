import type { ProjectTypeHit } from '../../shared/schemas.js';
import { isUnsafeArchivePath } from '../fs/safe-path.js';

interface Marker {
  type: string;
  /** Exact (case-insensitive) file name or a matching pattern. */
  match: string | RegExp;
}

/** Ordered: earlier entries are listed first in the result. */
const MARKERS: readonly Marker[] = [
  { type: 'Node.js', match: 'package.json' },
  { type: 'Python', match: 'requirements.txt' },
  { type: 'Python', match: 'pyproject.toml' },
  { type: 'Python', match: 'setup.py' },
  { type: 'Python', match: 'pipfile' },
  { type: 'Web', match: 'index.html' },
  { type: 'Rust', match: 'cargo.toml' },
  { type: 'Go', match: 'go.mod' },
  { type: 'Java', match: 'pom.xml' },
  { type: 'Java', match: /^build\.gradle(\.kts)?$/ },
  { type: 'Ruby', match: 'gemfile' },
  { type: 'PHP', match: 'composer.json' },
  { type: '.NET', match: /\.(csproj|sln)$/ },
  { type: 'Docker', match: 'dockerfile' },
  { type: 'Docker', match: /^docker-compose\.ya?ml$/ },
  { type: 'Flutter', match: 'pubspec.yaml' },
  { type: 'Tauri', match: 'tauri.conf.json' },
  { type: 'C/C++', match: 'cmakelists.txt' },
];

/** A project root is the archive root or a single wrapper folder (the usual zip layout). */
const MAX_DEPTH = 2;

/**
 * Detects project types from a list of file paths (a zip listing or a lone file name).
 * Only root-level markers (or one wrapper folder deep) count, so a vendored
 * `node_modules/x/package.json` never flags the whole archive as Node.js.
 */
export function detectProjectTypes(paths: readonly string[]): ProjectTypeHit[] {
  const candidates: { path: string; depth: number; base: string }[] = [];
  for (const raw of paths) {
    if (isUnsafeArchivePath(raw)) continue;
    const normalised = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalised.endsWith('/') || normalised.startsWith('__MACOSX/')) continue;
    const segments = normalised.split('/');
    if (segments.length > MAX_DEPTH) continue;
    const base = segments[segments.length - 1] ?? '';
    if (base === '' || base.startsWith('._')) continue;
    candidates.push({ path: normalised, depth: segments.length, base: base.toLowerCase() });
  }
  candidates.sort((a, b) => a.depth - b.depth);

  // Per type keep the SHALLOWEST marker; types keep the order of the MARKERS table.
  const best = new Map<string, { hit: ProjectTypeHit; depth: number }>();
  for (const marker of MARKERS) {
    const found = candidates.find((candidate) =>
      typeof marker.match === 'string' ? candidate.base === marker.match : marker.match.test(candidate.base),
    );
    if (!found) continue;
    const current = best.get(marker.type);
    if (!current || found.depth < current.depth) {
      best.set(marker.type, { hit: { type: marker.type, marker: found.path }, depth: found.depth });
    }
  }
  return [...best.values()].map((entry) => entry.hit);
}

const SCRIPT_EXTENSIONS = new Set([
  'py', 'pyw', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'lua', 'pl', 'r', 'sql',
  'html', 'css', 'scss', 'vue', 'svelte', 'dart', 'scala', 'ex', 'exs', 'zig',
]);

export const isScriptExtension = (ext: string): boolean => SCRIPT_EXTENSIONS.has(ext);

# Architecture

PromptCrate is a local-first Node.js app: a Hono HTTP server that owns a SQLite database and a folder of files, plus a React single-page UI served by the same process. Nothing leaves your machine.

## Repository layout

```
promptcrate/
├─ .github/workflows/ci.yml     lint + typecheck + test + build on every push / PR
├─ docs/ARCHITECTURE.md
├─ src/
│  ├─ shared/schemas.ts         Zod schemas = runtime validation AND TypeScript types (server + web)
│  ├─ server/
│  │  ├─ cli.ts                 `promptcrate serve | export | import`
│  │  ├─ app.ts                 builds the Hono app (middleware, routes, static UI, error mapping)
│  │  ├─ config.ts              env/flag parsing (Zod)
│  │  ├─ vault.ts               opens the data dir + DB; directory layout
│  │  ├─ errors.ts  util.ts  http.ts
│  │  ├─ db/                    database.ts (typed node:sqlite wrapper), migrations.ts (append-only)
│  │  ├─ fs/                    safe-path.ts (sanitize / traversal), atomic.ts (atomic writes & moves), hash.ts
│  │  ├─ middleware/            local-only.ts (Host + Origin checks, security headers)
│  │  ├─ routes/                prompts.ts  files.ts  misc.ts (rules, search, backup)
│  │  └─ services/              prompts  files  zip  project-detect  rules  search  tags  backup
│  └─ web/                      React + Tailwind UI (pages/, components/, api.ts)
└─ tests/                       Vitest unit + integration tests (real SQLite, real temp dirs)
```

Dependency direction: `routes -> services -> (db, fs)`; services never import routes; `shared` imports nothing local.

## Data directory (separate from the source code)

Default `~/.promptcrate` (override with `--data-dir` or `PROMPTCRATE_DATA_DIR`):

```
vault.db            SQLite (WAL)
files/inbox/        newly added, unsorted files
files/library/      organized files, in user folders
tmp/                in-flight uploads (swept on start)
trash/              deleted files (recoverable; never hard-deleted)
exports/            backups created from the UI
```

## Database schema (v1)

| Table | Purpose |
|---|---|
| `prompts` | id, title, notes, `current_version`, timestamps |
| `prompt_versions` | PK (`prompt_id`, `version`): prompt text, code, language, provider, model - **immutable** |
| `tags`, `prompt_tags`, `file_tags` | case-insensitive unique tags + many-to-many links |
| `files` | name, sha256, size, kind, status (`inbox`/`filed`), folder, notes, detected project types, inspection status; unique on (status, folder, name NOCASE) |
| `zip_entries` | stored archive listing per file (path, sizes, directory/unsafe flags) |
| `rules` | name, enabled, position, JSON conditions, JSON actions |
| `search_index` | FTS5 virtual table (`kind`, `ref_id`, `title`, `body`, `tags`), maintained by `services/search.ts` and rebuildable |

Migrations are an append-only list keyed by `PRAGMA user_version`; opening a vault created by a newer app is refused instead of risking damage.

## Safety design

- **Filesystem**: every name is sanitized; folders containing `..` are *rejected*; resolved paths must stay inside their root and are re-checked through symlinks. Writes go through a temp file + fsync + rename; moves publish with `link()` (atomic, never overwrites) with a copy fallback for cross-device/no-hardlink filesystems; the source is removed only after the destination is complete. DB updates that follow a disk move roll the move back on failure.
- **ZIP**: only the central directory is read (nothing is extracted or executed). Corrupt/locked/non-zip files produce a status, not an exception. Listings are capped at 50,000 entries.
- **Network**: binds `127.0.0.1`; Host must be loopback (anti DNS-rebinding); state-changing requests with a foreign `Origin` are refused (anti CSRF); CSP and `nosniff` headers; no login (it is single-user and local).
- **Input**: every request body/query is validated with Zod; unexpected errors return a generic 500 and are logged server-side only.
- **Search**: user text is converted to quoted FTS5 tokens, so FTS operators in input are inert.

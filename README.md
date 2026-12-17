# 📦 PromptCrate

**A local-first, open-source organizer for AI prompts, generated code, and `.zip` archives.**
Your data stays on your machine, in a folder that is kept completely separate from the source code.

- **Prompt-to-Code Vault** - store a prompt next to the code it produced, with provider/model (Claude, ChatGPT, Gemini, ...), notes and tags. Every change makes a new version (`v1`, `v2`, `v3`...), so nothing is ever lost.
- **Inbox & ZIP Peek** - drop archives, scripts and project files; look *inside* a `.zip` without extracting it, auto-detect project types (`package.json`, `requirements.txt`, `index.html`, ...), and spot duplicates by SHA-256.
- **Auto-Tidy rules** - "tag every `.py` file", "move zips containing `index.html` to `/Web-Apps`", with a dry-run preview before anything moves.
- **Instant search** - SQLite FTS5 over prompts, code, tags, notes and the file lists inside your zips.
- **Backup** - one-click export/import: a clean folder structure plus a `vault.json` metadata file.

## Requirements

- **Node.js 22.13 or newer** (PromptCrate uses Node's built-in SQLite, so there are no native modules to compile)
- npm 10+

## Install

```bash
git clone https://github.com/your-name/promptcrate.git
cd promptcrate
npm ci          # installs the exact versions in package-lock.json
npm run build
```

## Run

```bash
npm start
# PromptCrate running at http://127.0.0.1:4321
```

Open <http://127.0.0.1:4321>. Options:

```bash
node dist/server/cli.js serve --port 5000 --data-dir ~/Documents/my-vault
```

| Setting | Flag | Environment variable | Default |
|---|---|---|---|
| Data directory | `--data-dir` | `PROMPTCRATE_DATA_DIR` | `~/.promptcrate` |
| Port | `--port` | `PROMPTCRATE_PORT` | `4321` |
| Host | `--host` | `PROMPTCRATE_HOST` | `127.0.0.1` |
| Max upload (MB) | - | `PROMPTCRATE_MAX_UPLOAD_MB` | `2048` |

> PromptCrate has no login. Keep it on `127.0.0.1` (the default). If you bind another address it prints a warning, because anyone who can reach the port can read your vault.

### Development

```bash
npm run dev:server   # API on :4321 (auto-restarts)
npm run dev:web      # UI on http://localhost:5173 with hot reload (proxies /api)
```

## Where is my data?

Everything lives in the data directory, **never** inside the repository:

```
~/.promptcrate/
├─ vault.db          prompts, versions, tags, rules, search index
├─ files/inbox/      files you just added
├─ files/library/    files you organized into folders
├─ trash/            deleted files (recoverable)
└─ exports/          backups made from the UI
```

The repo's `.gitignore` also excludes `.promptcrate/`, `vault/`, `exports/` and `*.db`, so even a data folder created next to the code can never be committed or overwritten by `git pull`.

## Backup & restore

**From the UI:** *Backup* tab -> **Export now**. The backup appears in `<data dir>/exports/<name>/`.

**From the command line** (works with any destination):

```bash
node dist/server/cli.js export ~/Backups/promptcrate-2026-12-17
node dist/server/cli.js import ~/Backups/promptcrate-2026-12-17
```

An export contains:

```
vault.json                   all metadata: prompts + every version, tags, files, rules
prompts/<title>-<id>/v1.prompt.md, v1.code.ts, v2...   readable copies of every version
library/<folder>/<file>      your organized files
inbox/<file>                 unsorted files
```

Import is a **merge** and is safe to run repeatedly: anything already in the vault (matched by id) is skipped, nothing is overwritten, every file's SHA-256 is verified, and every path/name from the backup is re-sanitized. To move to a new computer, copy the export folder across and import it. You can also simply copy the whole data directory while PromptCrate is stopped.

## Quality checks

```bash
npm run lint        # ESLint (strict, type-aware, no `any`)
npm run typecheck   # tsc --noEmit, strict mode
npm test            # Vitest: unit + integration (real SQLite and real files)
npm run build       # server (tsc) + web (Vite)
npm run check       # all of the above
```

CI (`.github/workflows/ci.yml`) runs lint, type-check, tests and build on every push and pull request.

## Safety notes

- ZIP files are only *read* (their index); nothing is extracted or executed. Entries with `../` or absolute paths are flagged.
- Files are never overwritten: a name clash becomes `name (1).ext`. Moves are atomic, and are rolled back if the database update fails.
- "Delete" moves a file into `trash/`; it does not erase it.
- Known limits: archives list at most 50,000 entries (the true count is still shown); duplicate detection compares whole files, not files inside zips; `node:sqlite` is marked experimental by Node, and PromptCrate refuses to open a vault from a newer schema version instead of guessing.

## Contributing

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `test:`, `docs:`, `chore:`), keep `npm run check` green, and never edit a released migration in `src/server/db/migrations.ts` - add a new one.

## License

[MIT](LICENSE)

# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-17

### Added
- **Prompt-to-Code Vault**: prompts stored with generated code, AI provider/model, language, notes and tags. Every change to prompt text, code, language, provider or model creates a new immutable version (`v1`, `v2`, ...); old versions can be viewed and restored (as a new version).
- **Inbox & ZIP Peek**: drop `.zip` archives, scripts and project files. ZIP contents are listed from the archive index without extracting; corrupt, truncated, locked or non-zip files are reported instead of crashing. Zip-slip paths (`../`, absolute) are flagged.
- **Project detection** (`package.json`, `requirements.txt`, `index.html`, `Cargo.toml`, `go.mod`, ...).
- **SHA-256 duplicate detection** and duplicate groups view.
- **Safe file operations**: filename sanitizing, path-traversal and symlink-escape protection, atomic no-clobber moves/renames/writes with rollback, trash folder instead of hard delete.
- **Auto-Tidy rules** (extension, name, zip contents, project type -> add tags / move to folder) with a dry-run preview that provably changes nothing.
- **Full-text search** (SQLite FTS5) across prompts, code, tags, notes and zip file lists, with safe query building and highlighted snippets.
- **Backup**: export to a clean folder tree plus `vault.json`; idempotent, checksum-verified import. Available in the UI and via `promptcrate export|import`.
- Local web app (Hono + React + Tailwind) with DNS-rebinding and CSRF protection, bound to `127.0.0.1` by default.
- CI workflow running lint, type-check, tests and build.

[0.1.0]: https://github.com/your-name/promptcrate/releases/tag/v0.1.0

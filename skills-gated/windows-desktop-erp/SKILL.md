---
name: windows-desktop-erp
description: Auto-loaded on Windows for desktop/ERP projects (.csproj/.sln, Tauri, Electron). Prevents PowerShell quoting bugs, migration data loss, and flaky builds.
---

# Windows Desktop & ERP Builder

## Shell & path safety on Windows
- Always double-quote paths that may contain spaces (`"C:\Users\..."`); avoid chaining commands with POSIX-only syntax when running under PowerShell (`;` or `&&` in pwsh 7+, never `export FOO=bar`).
- Use `path.join` / `Path.Combine` in code and tests — never hardcode `/` or `\` separators in assertions.
- Watch out for locked `.exe` / `.dll` files: stop any running dev instance before rebuilding or replacing binaries.

## Safe local database & SQLite migrations
- Before running a schema migration or seed script against a local SQLite/SQL Server DB, copy the DB file to a disposable temp copy and test the migration there first.
- Keep migrations additive and idempotent (`CREATE TABLE IF NOT EXISTS`, guarded `ALTER TABLE`); never drop user tables or columns without an explicit backup step.
- Verify money/tax/quantity math uses exact decimal/integer types (`decimal` in C#, integer cents/micros in JS/TS), never binary floats.

## Build & smoke loop
- Run the narrowest build target first (`dotnet build <Project>.csproj --no-restore` or `npm run typecheck`), then targeted unit tests.
- Capture a screenshot of modified dialogs/grids and inspect it with `look_at_image` when verifying table alignment or DPI scaling.

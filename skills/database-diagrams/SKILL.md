---
name: database-diagrams
description: Design and visualize relational database schemas (PostgreSQL, MySQL, SQLite), ERDs, and SQL migrations. Defaults to repo DDL inspection plus interactive HTML ERDs via create_artifact; adds optional local drawDB and @drawdb/mcp.
---

# Database Diagrams

Turn SQL, Prisma, or Drizzle schemas into readable ERDs and clean, additive migrations.

## When to use what

| Goal | Use this first | Notes |
| --- | --- | --- |
| Visualize an existing SQL / Prisma / Drizzle schema right now | Read schema files + render an interactive Mermaid/SVG ERD via **Freepi `create_artifact`** | Zero install, self-contained HTML in `artifacts/design/`. |
| Write or evolve production tables and migrations | Edit repo SQL DDL / Drizzle / Prisma files directly | Always keep migrations additive and forward-only; verify with tests. |
| Interactive browser drag-and-drop ERD canvas with multi-dialect SQL export | Self-hosted **drawDB** (`drawdb-io/drawdb`) + optional **`@drawdb/mcp`** | Local OSS only — never pitch paid cloud signups. |
| Mathematical optimization, simulations, or numeric modeling | **`../data-models/SKILL.md`** | Separate from relational DB schema design. |

## 1. Zero-setup ERD workflow (default)

1. Inspect the source of truth in the repo (`migrations/*.sql`, `schema.prisma`, `schema.ts`, or `sqlite3 .schema`).
2. Check primary keys, foreign keys, unique constraints, indexes, and nullable columns.
3. Generate a clean, self-contained HTML ERD artifact via `create_artifact` (Mermaid `erDiagram` or clean inline SVG with table cards, FK arrows, and index badges) saved under `artifacts/design/`.
4. Verify the rendered diagram with `capture_screenshot` + `look_at_image` when layout complexity is high.

## 2. Safe migration & API contract loop

- **Back up before migrating:** Copy local `.sqlite` / `.db` files to a temporary copy before testing destructive or tricky migrations/seeds, and stop running app binaries first so Windows/SQLite file locks do not fail mid-migration.
- **Enforce integrity:** Keep migrations additive and forward-only, enable `PRAGMA foreign_keys = ON` in SQLite tests, store money as `INTEGER` micros or `NUMERIC`/decimal strings (never `FLOAT`/`REAL`), and verify SQL/ORM column nullability matches API DTOs (FastAPI/Pydantic, Drizzle, Prisma, Flutter models).

## 3. Self-hosted drawDB & `@drawdb/mcp` (optional OSS)

Use when the user explicitly wants an interactive drag-and-drop ERD editor or already runs drawDB:

1. Run drawDB locally from open-source source:
   ```bash
   git clone https://github.com/drawdb-io/drawdb.git
   cd drawdb && npm install && npm run dev
   ```
   (Serves locally on `http://localhost:5173`; exports PostgreSQL, MySQL, SQLite, MariaDB, and MSSQL DDL.)
2. If the user wants Freepi to read/update diagrams in their running drawDB instance, register `@drawdb/mcp` via `free-pi-cli mcp` in `~/.free-pi/agent/mcp.json` (`npx -y @drawdb/mcp@<pinned-version>`) with `DRAWDB_BASE_URL` pointing to their local instance.
3. Always review exported SQL against existing migrations before applying to a live database.

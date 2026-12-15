# Repository Guidelines

## Project Structure & Module Organization

- `shared/` — types and pure logic shared by server and web.
- `server/` — Express API: `domain/`, `storage/`, `routes/`, `tasks/`, `auth/`, and `tests/` with fixtures.
- `web/` — React 18 UI: `flow/`, `store/`, `components/`, `utils/`, and `styles/global.css`.
- `bin/chasun.mjs` — CLI; `scripts/` — maintenance tools; `template/` — scaffold; `doc/` — project documentation.
- Path aliases: `@shared` → `shared/`, `@web` → `web/`.

## Build, Test, and Development Commands

```bash
npm install
npm run dev        # Express :3001 + Vite :5173
npm run build      # Vite build → dist/web/, then backend typecheck
npm start          # Single port :3001, serves API and dist/web/
npm test           # Run all Vitest suites
npx vitest run server/tests/api.test.ts   # One file
npx vitest run -t "只读"                   # Filter by test name
npm run typecheck  # tsc --noEmit including web
npm run smoke      # Rebuild and run real-browser smoke test
```

Node ≥ 22.13 is required (`node:sqlite`). Copy `template/env.example` to `.env` for local Gitea access.

## Coding Style & Naming Conventions

- TypeScript strict mode, ESM (`type: module`), 2-space indentation, single quotes, semicolons.
- Import local modules with explicit `.ts` extensions; use `@shared`/`@web` aliases in web code.
- `PascalCase` for components/types, `camelCase` for functions/variables, role-based filenames.
- No ESLint or Prettier is configured; match surrounding code.
- Keep colors as CSS variables in `web/styles/global.css`; do not hard-code them in components.
- Return API responses as `{ ok: true, data }` or `{ ok: false, error: { code, message } }`.

## Testing Guidelines

- Use Vitest with supertest; name files `*.test.ts` in `server/tests/` or beside source.
- Isolate tests with `mkdtempSync`; set `process.env` before importing `config.ts`.
- `server/tests/roundtrip.test.ts` must stay green: `parse → serialize` is byte-identical.

## Commit & Pull Request Guidelines

- History uses concise prefixed messages such as `init: 初始提交`; prefer `<type>: <summary>` (`fix:`, `docs:`, `test:`).
- PRs should describe behavior changes, list validation commands, link issues, and include UI screenshots.
- Call out configuration or deployment impact (`CHASUN_BASE`, `READONLY`).

## Key Invariants & Configuration

- `OKR.md` is the sole target source; preserve `rawHeader`, `rawLines`, and `KR.raw` when unchanged.
- Write path: acquire lock → re-read file → parse → mutate → serialize → backup → write.
- Never commit `.env`, `data/`, `backups/`, or `dist/`.
- `CHASUN_BASE` is applied at runtime: the server mounts the app under the prefix and injects `<base href>` + `window.__OKR_BASE__` into `index.html`. The build output uses a relative base (`./`), so one build works at any prefix.

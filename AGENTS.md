# Supabase

Bun monorepo (`apps/`, `packages/`). Run package scripts with `pnpm <script>`, never
`bun run <script>` or `npm run`.

`pnpm check:all` (lint, format, knip, types, workflows, `tools/repo-policy.ts`) and the guard tests
own the mechanical rules; a failure's message is the rule. Run type, lint, and format
checks plus the affected `*.unit.test.ts` and `*.integration.test.ts` files. Do not run full E2E
unless asked. Before removing a CLI command or flag, changing telemetry, editing a docs overlay,
loading config, or adding I/O, read `apps/cli/docs/contracts.md`.

Write TypeScript runtime code in Effect. Read `node_modules/effect/AGENTS.md` and
`node_modules/effect/src/` instead of guessing APIs.

Non-breaking PRs target `develop`, breaking PRs target `next`; titles are conventional commits.
This repo is public: PRs, issues, and comments omit internal metrics (ratios are fine), vendor,
legal, pricing, or strategy details, and competitor names; keep internal context in Linear.

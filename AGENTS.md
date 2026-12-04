# Supabase

Bun monorepo with workspaces under `apps/` and `packages/`. Run package scripts with
`pnpm <script>`, never `bun run <script>` or `npm run`.

`pnpm check:all` (lint, format, knip, types, workflows, `tools/repo-policy.ts`) and the guard tests
own the mechanical rules; when one fails, its message is the rule. Run the type, lint, and format
checks plus the affected `*.unit.test.ts` and `*.integration.test.ts` files for what you changed
(`pnpm run test:unit` / `pnpm run test:integration` in the workspace). Do not run full E2E unless
asked.

Write TypeScript runtime code in Effect. `vendor/effect/` is the pinned Effect source: read it
instead of guessing APIs, and never edit it.

Non-breaking PRs target `develop`, breaking PRs target `next`; titles are conventional commits.
This repo is public: PRs, issues, and comments must omit internal metrics (ratios are fine),
vendor, legal, pricing, or strategy details, and competitor names. Keep internal context in Linear.

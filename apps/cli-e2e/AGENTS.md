# cli-e2e

End-to-end suite that runs the CLI against a local replay/record server. The
[README](README.md) explains the server, the fixture stores, and how to write each kind of test;
read it before adding or re-recording tests.

- Write tests with `testBehaviour` and return `runE2e(...)` from the body, passing the test's
  `signal`.
- Assertions must hold in both modes: replay serves one fixed placeholder ref, record serves real
  ones. Match refs by shape (`/[a-z]{20}/`, `expect.any(String)`), never the literal placeholder.
- Recording is destructive: `RECORD=true` wipes both fixture stores and repopulates only what the
  run exercises. A recording run exercises every test that should have a fixture, is never
  sharded, and is followed by a replay that passes with no changes.
- A test that cannot record reliably uses `skipIf(isRecording)` with a hand-authored scenario
  fixture.
- Do not add tests that rely on named projects already existing on staging.
- Many new fixture directories usually mean polling traffic or a stale normalization rule in
  `placeholder.ts`; collapse them with a placeholder instead of committing them.

Replay needs no credentials: `pnpm exec turbo run @supabase/cli-e2e#test:e2e:run` from the
repository root.

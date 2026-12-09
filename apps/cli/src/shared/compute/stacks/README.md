# Examples

Minimal deployable compute, one per way of packaging code for the lambda
backend. Each runtime directory is discovered by
`compute-stacks.macro.ts` and scaffolded verbatim by `compute new`; adding a
runtime here means adding it to `COMPUTE_RUNTIMES` too, which the macro checks
at build time. Each returns JSON that includes the `GREETING` secret (null until the
project has one), so the secret-rotation loop is visible in responses.

| Example      | Spec                                                                           | Notes                                                                                      |
| ------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `node`       | `{"runtime":"node","size":"2gb-1vcpu","exposure":"public","instances":1}`      | catalog runtime; entry `index.mjs` exports `{ fetch }`                                     |
| `deno`       | `{"runtime":"deno","size":"2gb-1vcpu","exposure":"public","instances":1}`      | catalog runtime; entry `main.ts` exports `{ fetch }`                                       |
| `functions`  | `{"runtime":"functions","size":"2gb-1vcpu","exposure":"public","instances":1}` | catalog runtime for Edge Functions code; entry `index.ts` exports `{ fetch }`              |
| `dockerfile` | `{"size":"2gb-1vcpu","exposure":"public","instances":1}`                       | no `runtime`: the context carries its own Dockerfile; the app serves plain HTTP on `$PORT` |

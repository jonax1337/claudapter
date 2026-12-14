# Third-party notices

The Messages/Responses translator in `src/translate.ts` and its original regression
tests are adapted from Rookery Agent, copyright (c) 2026 Jonas Laux, MIT License.
The full applicable MIT notice is included in `LICENSE`.

## run

GPT Code Mode (`src/sandbox.ts`) runs scripts with [`run`](https://github.com/vercel-labs/run)
2.1.14, Copyright 2023 Vercel, Inc., licensed under the Apache License, Version 2.0
(<http://www.apache.org/licenses/LICENSE-2.0>). It is Claudapter's only runtime
dependency and is installed from npm with Claudapter, not copied into it; its
`LICENSE` and its own `THIRD_PARTY_NOTICES.md` (the embedded `devalue` serializer and
the QuickJS WebAssembly runtime from `quickjs-wasi`, both MIT) ship in
`node_modules/run`. Claudapter uses `run` unmodified.

## Everything else

Development dependencies retain their own license files. Claudapter always launches
the user's separately installed Claude Code executable; Claude Code, Codex and
credentials are not bundled. Protocol interoperability does not imply endorsement
or an official cross-provider subscription integration.

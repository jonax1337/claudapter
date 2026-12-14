# Architecture and evidence boundaries

One Node.js 24 ESM package with one runtime dependency (the `run` sandbox for GPT Code
Mode), no daemon or database.
`launcher.ts` owns one gateway and one real Claude child. `models.ts` is the
registry for routing, picker rows and manifests; `agents.ts` derives the GPT agent files
from it. `providers.ts` separates provider credentials and request formats.
`translate.ts` is a pure adapted MIT Messages/Responses translator. `fallback.ts` owns scoped decisions and replay
guards. `integration.ts` supplies additive hooks and read-only MCP discovery. `code-mode.ts`
and `sandbox.ts` implement GPT Code Mode.

The gateway binds only 127.0.0.1 on an OS-selected port. A random 256-bit token
is checked before routes, parsing, catalog access or account spending. Only
explicit routes are accepted. HTTP bodies are capped at 16 MiB, SSE frames at
4 MiB, error bodies at 64 KiB, headers at 100, and an upstream turn stops after 10 minutes without any upstream data (an idle timeout, so long reasoning turns survive)
(each configured fallback attempt also has a bounded timeout). Requests are
canceled when clients leave or the server closes. Redirects are not followed.

The local token travels separately from Claude OAuth. Anthropic receives its
native auth and open-ended anthropic capability headers; ChatGPT receives only
the Codex account credential; compatible providers receive a dedicated key.
Runtime endpoint files contain a short-lived local token and use user-private
directories/0600 mode where supported. Windows relies on the user's inherited
profile ACLs. Any process with access to the user's own credentials/environment
is already inside this trust boundary. Do not share CLAUDAPTER_HOME across users.

Native `x-claude-code-session-id`, `x-claude-code-agent-id`, request-class and
prompt-ID headers establish attribution. Model names never establish agent
identity. A SubagentStart hook binds IDs to the GPT agent names. Unattributed,
auxiliary and compaction calls do not get main-session fallback. Interrupted
output poisons that prompt's scope, including retries requesting a different
model. Without a new prompt ID, explicit reset is required. A second body hash
guard blocks exact duplicates. This protects against native retry behavior as
well as internal fallback. A model-generated request to repeat an action in a
genuinely new user turn is outside the automatic replay boundary.

Codex credential refresh deliberately has one owner: the official Codex CLI.
Upstream currently uses process-local synchronization and guarded reload, not a
cross-process lock Claudapter could safely join. Inventing a private lock would
not protect concurrent Codex refresh. Claudapter only reads access tokens, pins
account identity for the launch, refuses expiry, and rereads renewed credentials.
No home-grown OAuth client or shared-file writes are shipped.

## GPT Code Mode

Claude Code does not offer its own Code Mode through a gateway, so Claudapter offers
ChatGPT models a REPL tool of its own when Code Mode is enabled. A script runs in
`run` (QuickJS in a worker thread) with no file system, process, environment,
network, timers or modules. Its one effectful host function asks for a Claude Code
tool and interrupts the run (a second one only reads the declared tool list); the
gateway answers Claude Code with those calls as ordinary `tool_use` blocks, so Claude
Code's permission prompts, hooks and sandbox decide every effect. A script can
therefore do nothing GPT could not do with direct tool calls. Host functions have no
side effects of their own, so repeating a step is safe.

The gateway keeps no script state between requests. A script's code, the record of
each step and the output GPT was given travel in Claude Code's history as marks,
thinking blocks with a `claudapter-repl:` signature that holds the mark and its HMAC
under a per-installation key (`code-mode.key` in the configuration home, 0600 where
supported). Marks that fail the HMAC are ignored, so neither another provider's
response nor an edited transcript can steer a script or GPT's view; no launch depends
on state another launch kept in memory. Marks are integrity-protected, not encrypted,
and hold nothing the transcript does not already hold. GPT's view of the history is
rebuilt from them by a pure function, collapsing a script's tool traffic into one
REPL call and its output so the view only ever appends; other providers get the marks
removed and see plain tool calls.

`run` resumes a script by replaying it against a ledger of its host calls. A step's
record stores only what changed in that ledger since the step before, refers to the
source and to tool results by digest (the results themselves by `tool_use` ID), and
derives a call's interruption payload from its arguments, so a script's history grows
with its own tool calls. The sandbox rebuilds the continuation from all of a script's
step records. A script continues only while Claude Code answers its step within the
same prompt ID; otherwise the response records it as abandoned.

## Primary references inspected on 2026-10-16

- [Claude model configuration](https://code.claude.com/docs/en/model-config): native model switching, session-only `s`, persistence, native fallback exclusions and context behavior.
- [Gateway protocol](https://code.claude.com/docs/en/llm-gateway-protocol): attribution/hint headers, protocol events, retry and capability semantics.
- [Gateway connection](https://code.claude.com/docs/en/llm-gateway-connect): base URL and authentication configuration.
- [Settings reference](https://code.claude.com/docs/en/settings-reference#modelpicker): picker sources and precedence.
- [Native subagents](https://code.claude.com/docs/en/sub-agents): full model IDs and model-override precedence.
- [Hooks](https://code.claude.com/docs/en/hooks): additive context and agent-name/ID binding.
- [Codex request structs](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/common.rs) and [SSE handling](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/sse/responses.rs): Responses protocol.
- [Codex provider base URLs](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/lib.rs): current ChatGPT `/backend-api/codex` base URL; the adapter uses its `/responses` endpoint.
- [Codex auth manager](https://github.com/openai/codex/blob/main/codex-rs/login/src/auth/manager.rs), [storage](https://github.com/openai/codex/blob/main/codex-rs/login/src/auth/storage.rs) and [app-server v1 auth protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v1.rs): storage/refresh design inspection. Merely exposing a refresh RPC does not prove cross-process refresh safety.

Official documentation establishes intended interfaces; local live acceptance
establishes the tested compatibility subset. Neither establishes support for all
models, all future versions, undisclosed keychains or every provider.

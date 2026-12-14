# Changelog

All notable changes to Claudapter. Versions before 1.0 are release candidates.

## 0.3.0-rc.1 — 2026-12-14

- **Removed the optional TUI.** `claudapter tui`, its OpenTUI/OpenCode interface and the
  Bun requirement are gone; `claudapter` launches the native Claude Code CLI as before.
  The TUI's runtime dependencies went with it. The `model` and `modelEffort` config keys
  of the TUI are still accepted and ignored, so existing configurations keep loading.
- **Automatic GPT agents:** every launch offers one sub-agent per ChatGPT model of the
  account's catalog (`claudapter:gpt-6.3-astra`, …), which Claude may delegate to on its
  own or when asked; `"gptAgents": false` turns them off. `claudapter agents enable` is
  gone and the `agents` config key is accepted and ignored. Fallback `scopes` are now
  `main` or a model ID.
- **GPT prompt caching:** tool loops on ChatGPT models now reuse about 99 % of the
  previous prompt (measured live with Claude Code 2.1.346; before: about 36–60 %).
  Claude Code's mid-conversation system turns (hook context, reminders, late tool
  declarations) stay in place as developer messages instead of rewriting the front of
  every prompt, the system prompt is sent as the first input item like the Codex CLI
  does, and sub-agents and side requests get prompt caches of their own.
- **Late-loaded tools for GPT:** tools that Claude Code declares mid-conversation
  (deferred MCP tools via `tool_addition`) are now callable by GPT models; before, they
  were silently dropped.
- **Leaner hook context:** the model/policy snapshot is sent at session and agent start
  and afterwards only when it changes, instead of after every tool call (about 2.9k
  characters each time, for every model).
- **Diagnostics:** `CLAUDAPTER_TRACE=1` also prints a privacy-safe outline per prompt
  (hashes, item counts, the first changed item, cached tokens) to debug cache misses.
- **Build:** TypeScript 7 (with `types: ["node"]`, which TypeScript no longer infers).
- **GPT Code Mode (opt-in):** Claude Code does not offer its own Code Mode (`REPL`/`Poll`)
  through a gateway, so ChatGPT models get a REPL tool of Claudapter's own. GPT writes a
  JavaScript script that calls Claude Code's tools; the gateway runs it in the `run`
  sandbox (no file, network or process access) and hands every tool call to Claude Code
  as an ordinary tool call with its permissions and hooks. Only the script's return value
  and console output reach GPT. The state travels in Claude Code's history as marks signed
  with a per-installation key, not in the gateway, so resumed sessions keep their
  scripts' history and forged or edited marks are ignored. On with
  `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` from the environment, the user settings or
  `--settings` (never a project's settings), or forced on or off with the new `codeMode`
  config key. Not supported: `Poll`, background scripts, variables kept between REPL
  calls, images inside scripts.
- **Dependency:** `run` 2.1.14 (Apache-2.0) is Claudapter's only runtime dependency.
- **Non-streaming GPT responses** list their blocks in streamed order, as the stream does.

## 0.2.0-rc.8 — 2026-10-18

- **Gateway:** the fixed 120-second limit per request is now an idle timeout. A request
  stops only after the upstream sends nothing for 10 minutes, so long GPT reasoning turns
  no longer end in "Gateway request stopped" or a blocked turn. Interrupted-turn events
  name the cause.
- **GPT reasoning:** shown as native Claude Code thinking instead of
  `[Reasoning summary]` text in the answer. Summary paragraphs stay separated. The
  encrypted reasoning is returned to the same GPT model on the next request, so it
  keeps its chain of thought across tool calls. These blocks never reach Claude, Z.ai
  or Ollama.
- **GPT tool use:** parallel tool calls are allowed, as Claude Code's own instructions
  expect, unless Claude Code disables them.

## 0.2.0-rc.7 — 2026-10-17

First public release candidate.

- **TUI:** the composer shows the provider's display name (`Claude`, `Z.ai`, `Ollama`)
  instead of its internal ID; Ollama gained a label.
- **Removed** the superseded Ink-based TUI and its `ink`, `react` and `@inkjs/ui`
  dependencies. `claudapter tui` has used the OpenTUI interface since rc.3.
- **Install:** dropped the `--omit=optional` recommendation. It also removed OpenTUI's
  per-platform native renderer, so `claudapter tui` could not start.
- **Build:** `npm run build` cleans `dist/` first, so removed modules cannot linger
  in the packed artifact.
- **CI:** installs Bun, runs the TypeScript check and the OpenTUI test suite.
- **Docs:** new README and [configuration reference](docs/configuration.md); internal
  planning and evidence moved to [docs/internal](docs/internal/); added CONTRIBUTING,
  SECURITY and issue templates.

## 0.2.0-rc.6 — 2026-10-17

- Auto-detected local Ollama models through the Anthropic-compatible passthrough,
  with honest context reporting and mid-session refresh.

## 0.2.0-rc.5 — 2026-10-17

- Multi-account profiles (`claudapter profile …`, `--profile`), `sonnet@<profile>`
  model IDs and account rotation as an explicit fallback target.
- Routine per-request routing lines moved behind `CLAUDAPTER_ROUTE_LOG=1`.

## 0.2.0-rc.4 — 2026-10-17

- TUI transcript parity (diffs, tool views, images, tables), native flows (`/btw`,
  `/cd`, Vim mode), typed fallback notices with one-key recovery, sub-agent isolation
  with tabs, six contrast-checked themes.

## 0.2.0-rc.3 — 2026-10-17

- Graphical `/usage`, `/context` and `/diff` panels, `/settings` hub, Z.ai preset,
  quota pre-emption for enabled fallback rules.
- TUI moved to OpenTUI with components adapted from OpenCode.

## 0.2.0-rc.1 – rc.2 — 2026-10-16

- Optional TUI, maximum catalog context and provider-aware usage accounting.

## 0.1.0-rc.1 — 2026-10-16

- Initial release candidate: loopback gateway, ChatGPT models in the native `/model`
  picker, GPT-backed native agents, read-only discovery and explicit opt-in fallback.

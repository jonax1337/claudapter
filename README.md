<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg">
  <img src="docs/assets/logo-dark.svg" alt="claudapter — Your Claude Code. Your choice of models." width="560">
</picture>

[![Release](https://img.shields.io/badge/release-0.3.0--rc.1-d97757?style=flat-square)](https://github.com/jonax1337/claudapter/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-3fb950?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-5fa04e?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-%E2%89%A52.1.301-d97757?style=flat-square)](https://code.claude.com)
[![Platforms](https://img.shields.io/badge/platform-windows%20%7C%20macOS%20%7C%20linux-6e7681?style=flat-square)](#requirements)

[Install](#install) · [Quick start](#quick-start) · [Commands](#commands) · [Configuration](docs/configuration.md) · [Security](#security-model)

</div>

---

Claudapter launches your installed [Claude Code](https://code.claude.com) with a
temporary, loopback-only model gateway. Your normal Claude setup keeps working —
settings, permissions, skills, plugins, MCP servers, hooks and sessions — and the
native `/model` picker gains models from your other accounts.

<table>
<tr>
<td width="50%" valign="top">

### More models, same Claude Code

- **ChatGPT** models from your Codex account catalog, at full catalog context
- **A second Claude account** through profiles — `sonnet@work`
- **Z.ai GLM** and other Anthropic-compatible providers with your own key
- **Local Ollama** models, auto-detected at every launch

</td>
<td width="50%" valign="top">

### Built for control

- **Explicit fallback** — "on a Sonnet rate limit, continue on GLM", off by default
- **A GPT sub-agent per ChatGPT model** — Claude delegates on its own or when you ask, on your ChatGPT quota
- **Provider-aware usage** — tokens counted per actual model, quotas per account
- **Prompt caching for GPT** — tool loops reuse the cached prompt like the Codex CLI does
- **GPT Code Mode** — opt-in: GPT batches tool calls in sandboxed scripts, each call still a normal Claude Code tool call

</td>
</tr>
</table>

> [!NOTE]
> Claudapter is an independent compatibility tool, not affiliated with or endorsed by
> Anthropic, OpenAI, Z.ai or Ollama. It uses your own subscriptions and keys; staying
> within each provider's terms is your responsibility.
>
> This is a **release candidate** — see [Status and limitations](#status-and-limitations).

## Requirements

| Requirement | Why |
| --- | --- |
| [Node.js](https://nodejs.org) **24** or newer | Runs the launcher and gateway |
| [Claude Code](https://code.claude.com) **2.1.301** or newer | The engine Claudapter launches; tested live with 2.1.346 |
| [Codex CLI](https://github.com/openai/codex) login (`codex login`) | Only for ChatGPT models; the file-backed login is read, never written |

Windows, macOS and Linux are supported by design; day-to-day testing happens on
Windows 11 with PowerShell.

## Install

Claudapter is not published to npm. Install a release tarball from
[GitHub Releases](https://github.com/jonax1337/claudapter/releases):

```sh
npm install --global https://github.com/jonax1337/claudapter/releases/download/v0.3.0-rc.1/claudapter-0.3.0-rc.1.tgz
claudapter setup
claudapter doctor
```

Or build it from source:

```sh
git clone https://github.com/jonax1337/claudapter.git
cd claudapter
npm ci
npm pack
npm install --global ./claudapter-0.3.0-rc.1.tgz
```

Installing adds a `claudapter` command. It does **not** replace `claude`, edit your
shell profile, or rewrite global Claude settings. `claudapter setup` only creates
Claudapter's own configuration under `~/.claudapter`.

Sign in with the official tools if you have not already:

```sh
claude auth login
codex login        # only needed for ChatGPT models
```

## Quick start

Start Claude Code through Claudapter in any project:

```sh
cd path/to/your/project
claudapter                      # native Claude Code, with extra models in /model
claudapter -- --continue        # everything after -- goes to Claude Code
claudapter -- --model gpt-6.1-sol
```

Then open `/model`. Select a row and press **s** to switch for this session only;
**Enter** saves it as Claude's default (choose a Claude model again later if you
want plain `claude` to keep working without Claudapter).

See which models your accounts actually offer:

```sh
claudapter models
claudapter providers
```

Model IDs depend on your account catalog — copy them from `claudapter models`
rather than from examples in this README.

## Commands

| Command | Purpose |
| --- | --- |
| `claudapter [-- <claude args>]` | Launch native Claude Code through the gateway |
| `claudapter setup` / `doctor` | Create configuration / diagnose the environment |
| `claudapter models` / `providers` | List routable models and provider readiness |
| `claudapter usage [--refresh] [--json]` | Provider-aware token usage and account quotas |
| `claudapter profile add\|login\|list\|remove\|default <name>` | Manage additional accounts |
| `claudapter --profile <name>\|none` | Launch once under a profile |
| `claudapter provider add [zai]` | Add an Anthropic-compatible provider |
| `claudapter fallback show` / `reset …` | Inspect or reset explicit fallback state |
| `claudapter sessions` | List launcher runtime IDs (used by `fallback reset`) |

Configuration — profiles, fallback rules, providers, Ollama, context and usage —
is documented in **[docs/configuration.md](docs/configuration.md)**.

## How it works

```mermaid
flowchart LR
  cli(["claudapter"]) -- launches --> cc["<b>Claude Code</b><br/>your install, settings,<br/>permissions and sessions"]
  cc -- "Messages API" --> gw

  subgraph gw ["Claudapter gateway"]
    direction TB
    router["<b>route by model ID</b><br/>127.0.0.1 · per-launch token"]
    fb["<b>explicit fallback</b><br/>opt-in · before any output"]
    router -. "429 / 5xx" .-> fb
  end

  gw --> accounts

  subgraph accounts ["your accounts"]
    direction TB
    anthropic["<b>Claude</b><br/>claude-* · sonnet@profile"]
    chatgpt["<b>ChatGPT</b><br/>gpt-* via Responses"]
    zai["<b>Z.ai & co.</b><br/>glm-* · Anthropic API"]
    ollama["<b>Ollama</b><br/>local models"]
    anthropic ~~~ chatgpt ~~~ zai ~~~ ollama
  end
```

Every launch starts one gateway bound to `127.0.0.1` on a random port, protected
by a random per-launch token, and one Claude Code child process. Requests are
routed strictly by model ID. Claude models pass through with their native auth;
ChatGPT requests are translated between the Messages and Responses protocols;
compatible providers receive only their own key. A temporary session plugin adds
model/policy context, one GPT agent per ChatGPT model and a read-only discovery MCP server. When
Claude Code exits, the gateway closes and temporary files are removed.

Details: [docs/architecture.md](docs/architecture.md).

## Security model

- **Nothing is bypassed.** No permission-bypass flags, no global alias remapping,
  no silent edits to native settings. Native permission prompts stay in charge, also
  for GPT Code Mode: its scripts run in a sandbox without file, network or process
  access, and every tool call they make is an ordinary Claude Code tool call.
- **Credentials stay with their owners.** Claude and Codex logins are read, never
  written or refreshed by Claudapter; the official CLIs remain the only refreshers.
  Provider keys are referenced by environment-variable name, never stored.
- **Loopback only.** The gateway listens on `127.0.0.1` and checks a 256-bit token
  before doing anything; bodies, frames and turns are size- and time-bounded.
- **GPT agents delegate on their own.** The automatic GPT agents send the delegated task
  and its tool results to OpenAI under your ChatGPT account, and Claude may delegate to
  them without being asked; `"gptAgents": false` turns them off.
- **Fallback is off by default.** A fallback rule must be written explicitly in
  your user configuration (project files cannot enable one). Enabling a
  cross-provider rule authorizes sending that conversation to the listed targets.
- **No replay after output.** If a response has started streaming, Claudapter never
  splices in another model's answer; recovery needs a new prompt from you.
- **No secrets in logs.** Diagnostics (`CLAUDAPTER_TRACE=1`) contain model IDs,
  scopes, statuses, tool names, token counts and short hashes of prompt items —
  never conversation bodies or credentials.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Status and limitations

Version **0.3.0-rc.1** is a release candidate. The automated suite runs against
fixture accounts in isolated homes; several flows have additionally been accepted
live on Windows with Claude Code 2.1.346. Not yet accepted live, and therefore not
claimed:

- account rotation with a real second Claude account and a real rate limit
- native sandboxing on Windows, external OAuth flows, remote control
- GPT Code Mode in an interactive session, including interrupting a waiting script
  (headless `claude -p` runs were accepted live: parallel calls in one script, a
  denied call, a switch to Claude mid-conversation and a resume in a new launch)

Known behavior to be aware of:

- Claude Code's own **Code Mode** (the `REPL` and `Poll` tools) is not offered through a
  gateway or proxy, so Claude models run without it in Claudapter sessions. For GPT
  models Claudapter offers its own REPL tool, opt-in through
  `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` (environment or user settings, never a project's)
  or the `codeMode` config key:
  [GPT Code Mode](docs/configuration.md#gpt-code-mode). Not supported there: `Poll` and
  background scripts, variables kept between REPL calls, and images inside scripts.
- Native **auto** permission mode may call a Claude safety-classifier model; with a
  GPT main model use `--permission-mode default`.
- Account quotas without a provider interface are shown as **unknown**, never zero.
  Dollar costs are not inferred from subscription tokens.
- Ollama reports a model's *trained* context; the server's loaded window
  (`OLLAMA_CONTEXT_LENGTH`) can be smaller and truncates silently.
- Redacted thinking, hosted tools, documents and structured output formats are
  rejected for cross-provider routing rather than approximated.

## Development

```sh
npm ci               # needs Node 24
npm run check        # TypeScript
npm test             # build + Node suite
```

Tests use fixture credentials and disposable homes; they never touch your real
accounts. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/configuration.md](docs/configuration.md) | Profiles, fallback, providers, Ollama, GPT Code Mode, context and usage |
| [docs/architecture.md](docs/architecture.md) | Gateway, routing, trust boundaries |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

## License

[MIT](LICENSE) © 2026 Jonas Laux. Third-party attributions (the Rookery Agent translator,
the Apache-2.0 `run` sandbox) are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

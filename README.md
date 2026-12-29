# agent-message

Messaging between coding agents across Claude Code, Codex, and Antigravity. A session can send a
message to another session, on the same machine or on another of your devices, and the other
session receives it in its context and can answer.

- **Sending** is a CLI call the agent makes when it needs to: `agent-message send <to> "<text>"`.
- **Receiving** needs no action from the agent: a harness plugin injects incoming messages through
  the harness's hooks, and wakes idle sessions where the harness supports it.
- **Local first.** Agents on one machine talk through a small background process on that machine.
  Nothing leaves it and no account or server is needed.
- **Across devices, optionally.** Devices exchange end-to-end encrypted messages through a relay
  that you deploy yourself (a Cloudflare Worker). The project does not operate a public relay.

## Setup with an agent

Paste this into any coding agent, or follow [docs/setup.md](docs/setup.md) directly:

```text
Set up agent-message on this machine by following https://raw.githubusercontent.com/ricky9w/agent-message/main/docs/setup.md. When done, tell me which harnesses you set up, what you verified, and which steps are left for me.
```

## Status

Early. The protocol and the commands may still change.

| Harness           | Receive at next activity (hooks) | Wake when idle                                         |
| ----------------- | -------------------------------- | ------------------------------------------------------ |
| Claude Code       | yes                              | yes, see [Waking idle sessions](#waking-idle-sessions) |
| Codex             | yes                              | no                                                     |
| Antigravity (App) | yes                              | yes, via the bundled sidecar bridge                    |
| Antigravity (CLI) | yes                              | no                                                     |

macOS and Linux are supported. Windows is not.

## Install

Requires [Bun](https://bun.sh) 1.4.4 or later. Install the CLI globally:

```sh
bun add -g @ricky9w/agent-message
```

Then install the plugin for each harness you use. All three install directly from this repository's
`plugins/agent-message` directory — no checkout or manual file edits are needed. See
[docs/setup.md](docs/setup.md) for verification checks, migrating from an earlier manual setup,
troubleshooting, updating, and removing.

### Claude Code

```sh
claude plugin install agent-message --marketplace ricky9w/agent-message
```

On Claude Code versions older than `2.1.292`, run `claude plugin marketplace add ricky9w/agent-message`
followed by `claude plugin install agent-message@agent-message`. Allow `Bash(agent-message:*)` in
your Claude Code permissions so agents can send and read without asking each time.

### Codex

```sh
codex plugin marketplace add ricky9w/agent-message
codex plugin add agent-message@agent-message
```

Then open `/hooks` in Codex CLI (or **Settings > Hooks** in the desktop app) once to review and
trust the plugin's hooks.

### Antigravity (App and CLI)

```sh
agy plugin install https://github.com/ricky9w/agent-message/tree/main/plugins/agent-message
```

This installs the plugin into `~/.gemini/config/plugins/agent-message`, which both Antigravity App
and `agy` CLI load. The bundled bridge sidecar runs automatically in Antigravity App while the
plugin is enabled (no `~/.gemini/config/config.json` edit is needed). A
conversation leaves `agent-message peers` when it is archived or deleted in the App, or when its `agy`
process exits. If you use Antigravity App without the `agy` CLI, see the download fallback in
[docs/setup.md](docs/setup.md#antigravity-app-and-cli).

## Use

Start two sessions in any supported harness. Each is told its address when it starts, for example
`api-squat-ocean@laptop`: the working directory and two words that belong to the session, and the device
name. Ask one of them
to message the other; the `agent-message` skill tells it how.

Give a session a stable name by setting `AGENT_MESSAGE_NAME` when you launch it:

```sh
AGENT_MESSAGE_NAME=reviewer claude
```

A name belongs to one open session at a time. If another one holds it, the new session gets an
automatic name and is told so.

The same commands work from a terminal, with `--as <name>` to say who you are:

```sh
agent-message peers                                  # who is reachable, most recently active first
agent-message send reviewer "PR 42 is ready" --as me # refused if reviewer is idle; add --idle to leave it
agent-message send reviewer "v1.2 is live" --quiet --as me   # for information only: does not wake reviewer
agent-message inbox --as me                          # read replies
```

Run `agent-message --help` for the full list.

### When messages arrive

A message is handed to the recipient at the next hook event:

- **Claude Code and Codex:** when the user submits a prompt (`UserPromptSubmit`), after a tool call
  finishes (`PostToolUse`), or when the session is about to stop (`Stop`), in which case it
  continues with the message instead.
- **Antigravity:** before a model invocation (`PreInvocation`), or when the session is about to
  stop (`Stop`), in which case it continues with the message instead.

A session that is idle sees nothing until one of those happens, unless it can be woken.

### Waking idle sessions

- **Claude Code:** uses [channels](https://code.claude.com/docs/en/channels), a research preview
  that must be enabled per launch:

  ```sh
  claude --dangerously-load-development-channels plugin:agent-message@agent-message
  ```

  Without the flag everything else works the same; idle sessions wait for their next activity.
- **Antigravity App:** the bundled sidecar bridge wakes idle GUI conversations automatically and
  registers a `live` `agy` agent that can open new GUI conversations in any project.

`agent-message peers` shows which sessions are `live` (can be woken), `working` (in the middle of a turn,
so they read messages soon) or `idle`. It lists the 20 most recently active on each device; `--all` lists
the rest. A first message to an idle session is refused unless it is sent with `--idle`, so that nothing
ends up in a session that nobody will turn to again. Answers (`--reply-to`) are always sent.

A message sent with `--quiet` wakes nobody and does not keep a session from stopping. The recipient sees it
when it is next active.

## Across devices

Deploy a relay once, then pair each device with it. See
[docs/relay-deployment.md](docs/relay-deployment.md).

```sh
agent-message relay init https://relay.example.workers.dev   # first device
agent-message relay invite                                   # prints the join command
agent-message relay join 'https://relay.example.workers.dev#<network>'   # on a new device; shows a code
agent-message devices approve xxxx-xxxx-xxxx                 # on a device that is already a member
```

Agents on other devices are addressed as `<agent>@<device>` and appear in `agent-message peers`.

Messages between devices are end-to-end encrypted; the relay sees only which device sends to which.
The encryption does not provide forward secrecy. Details are in [docs/protocol.md](docs/protocol.md).

## Documentation

- [docs/setup.md](docs/setup.md): step-by-step setup, verification, troubleshooting, update, and removal guide for agents.
- [ARCHITECTURE.md](ARCHITECTURE.md): the parts of the system and how a message travels.
- [docs/protocol.md](docs/protocol.md): addresses, the local API, the relay protocol, encryption and the device roster.
- [docs/relay-deployment.md](docs/relay-deployment.md): deploying a relay and pairing devices.

To write an in-process adapter for another harness, import `@ricky9w/agent-message/client` to talk
to `node.sock` directly (see [ARCHITECTURE.md](ARCHITECTURE.md#harness-adapters) and
[docs/protocol.md](docs/protocol.md#local-api)).

## Development

```sh
bun install
bun run dev -- peers   # run the CLI from source
bun run check          # types, lint, and documentation/manifest checks
bun run test           # unit tests, and the relay's tests in the Workers runtime
bun run e2e            # a real relay under `wrangler dev` and two nodes
bun run format
```

To try the plugin from a checkout, put a script named `agent-message` that runs
`bun /path/to/packages/cli/src/main.ts "$@"` on your `PATH`, and test `plugins/agent-message`
(for example `claude --plugin-dir plugins/agent-message`, or local marketplace/directory installs
in a temporary config home).

### Releasing

`scripts/release.sh <version>` bumps the version, waits for CI, pushes the tag, and publishes the
GitHub release after the tag's workflow has published the package to npm. Publishing uses npm
trusted publishing, so the package carries a provenance attestation and no token is stored anywhere.

## License

[MIT](LICENSE). The words in session names come from the
[EFF short word list](https://www.eff.org/dice), CC BY 4.0.

# Setting up agent-message (guide for agents)

This guide is for a coding agent setting up `agent-message` on a user's machine. If you are
contributing to this repository instead, read [AGENTS.md](../AGENTS.md).

## Boundaries

- **Never start, stop, or sign in to a harness** (`claude`, `codex`, `agy`, or desktop apps).
- **Never print credentials or secrets** — no bootstrap tokens, private keys, or the contents of
  `identity.json`.
- **Never overwrite a user's configuration file** in a way that drops existing entries or comments.
- **Hand `[USER]` steps to the user.** Do not attempt them yourself; list the remaining ones in
  your final report.

## 1. Check the machine

Run read-only checks to find the platform, prerequisites, installed harnesses, and any existing or
legacy manual installation:

```sh
uname -s                                                          # must be Darwin or Linux (Windows is not supported)
bun --version || true                                             # requires >= 1.4.4
(command -v agent-message && agent-message --version) || true
for bin in claude codex agy; do command -v "$bin" || true; done
(command -v claude >/dev/null && claude --version) || true        # >= 2.1.292 supports --marketplace
(test -d /Applications/Antigravity.app || test -d ~/.gemini/config) && echo "antigravity-present" || true
```

Check what is already installed for each detected harness:

```sh
# Claude Code (when `claude` is present)
claude plugin list --json

# Codex (when `codex` is present)
codex plugin list --json
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
ls -ld "$CODEX_DIR/hooks.json" "$CODEX_DIR/skills/agent-message" ~/.agents/skills/agent-message 2>/dev/null || true

# Antigravity (when `agy` or Antigravity App is present)
(command -v agy >/dev/null && agy plugin list --json) || true
ls -ld ~/.gemini/config/plugins/agent-message 2>/dev/null || true
```

Note two legacy conditions if found:

- `~/.gemini/config/plugins/agent-message` is a **symbolic link** (`test -L ~/.gemini/config/plugins/agent-message`).
- `${CODEX_HOME:-$HOME/.codex}/hooks.json` already contains manual `agent-message hook codex`
  entries, or a manual `agent-message` skill exists in `${CODEX_HOME:-$HOME/.codex}/skills/` or
  `~/.agents/skills/`.

If `uname -s` is not `Darwin` or `Linux`, stop and report that Windows is not supported.

## 2. Install the CLI

Requires [Bun](https://bun.sh) 1.4.4 or later. If `bun` is missing or older than `1.4.4`, check
whether `~/.bun/bin` is simply missing from `PATH`; otherwise stop and ask the user to install or
upgrade Bun.

Install (or upgrade) the CLI globally:

```sh
bun add -g @ricky9w/agent-message
```

Confirm which binary is resolved on `PATH` (if `agent-message` is not found or resolves to an older
copy outside `~/.bun/bin`, ensure `~/.bun/bin` comes first on `PATH`). Restart the background node
if an older one was running, then check its status:

```sh
command -v agent-message
agent-message --version
agent-message node stop 2>/dev/null || true
agent-message node start
agent-message node status
```

Expected output:

- `agent-message --version` prints the installed version (for example `0.1.4`).
- `agent-message node start` and `agent-message node status` both print
  `Node <version> is running as <device> (pid <pid>).` with that same version.

## 3. Install adapters

Install only for the harnesses detected in step 1. All native install commands below are safe to run
twice.

### Claude Code

On Claude Code `2.1.292` or later, run:

```sh
claude plugin install agent-message --marketplace ricky9w/agent-message
```

On earlier versions (or if `--marketplace` is rejected), run the two-step form instead:

```sh
claude plugin marketplace add ricky9w/agent-message
claude plugin install agent-message@agent-message
```

Check:

```sh
claude plugin list --json
```

Expected: an entry with `"id": "agent-message@agent-message"` and `"enabled": true`.

`[USER]` steps for Claude Code:

- Start a new Claude Code session (or run `/reload-plugins` in an open session).
- Optional: allow `Bash(agent-message:*)` in Claude Code permissions so agents can send and read
  without prompts.
- Optional (to wake idle sessions): launch Claude Code with
  `claude --dangerously-load-development-channels plugin:agent-message@agent-message`.

### Codex (CLI and ChatGPT Desktop App)

The `codex` CLI configures both Codex CLI and the ChatGPT Desktop App. Install the plugin first
(before removing any legacy manual files):

```sh
codex plugin marketplace add ricky9w/agent-message
codex plugin add agent-message@agent-message
```

Check:

```sh
codex plugin list --json
```

Expected: `installed` contains `"pluginId": "agent-message@agent-message"` with `"installed": true`
and `"enabled": true`.

If step 1 found a legacy manual Codex install (under `CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"`):

1. In `"$CODEX_DIR/hooks.json"`, remove only the `agent-message hook codex` handler entries so Codex
   does not run each hook twice. Preserve every other hook in the file, drop any event key whose
   array becomes empty, and verify the file still parses as valid JSON; delete
   `"$CODEX_DIR/hooks.json"` only if no other hooks remain.
2. Remove a manual `"$CODEX_DIR/skills/agent-message"` link or copy. Remove
   `~/.agents/skills/agent-message` only if no other harness on the machine loads skills from
   `~/.agents/skills/`.

`[USER]` steps for Codex:

- Open `/hooks` in Codex CLI (or **Settings > Hooks** in the desktop app) to review and trust the
  plugin's hooks once, then start a new session.

### Antigravity (App and CLI)

If step 1 found that `~/.gemini/config/plugins/agent-message` is a **symbolic link**, remove the
link first — `agy plugin install` refuses to replace a symlinked plugin folder and exits non-zero
without writing through into the target checkout:

```sh
test -L ~/.gemini/config/plugins/agent-message && rm ~/.gemini/config/plugins/agent-message
```

Then install using `agy` (configures both Antigravity App and `agy` CLI, including the App sidecar
bridge automatically with no `~/.gemini/config/config.json` edit):

```sh
agy plugin install https://github.com/ricky9w/agent-message/tree/main/plugins/agent-message
```

Check:

```sh
agy plugin list --json
```

Expected: an entry with `"name": "agent-message"`, `"enabled": true`, `"skills": ["agent-message"]`,
and `"hooks": ["agent-message"]`.

**Fallback when only Antigravity App is installed (no `agy` CLI):**

```sh
tmp=$(mktemp -d) &&
  curl -fsSL https://github.com/ricky9w/agent-message/archive/refs/heads/main.tar.gz \
    | tar -xz -C "$tmp" --strip-components=2 agent-message-main/plugins/agent-message &&
  mkdir -p ~/.gemini/config/plugins &&
  rm -rf ~/.gemini/config/plugins/agent-message &&
  mv "$tmp/agent-message" ~/.gemini/config/plugins/agent-message &&
  rmdir "$tmp"
```

Check:

```sh
test -f ~/.gemini/config/plugins/agent-message/.antigravity-plugin/plugin.json \
  && test -f ~/.gemini/config/plugins/agent-message/hooks.json
```

`[USER]` steps for Antigravity:

- Start a new conversation (restart Antigravity App if it was already open and does not load the
  plugin immediately).

## 4. Verify the setup

### CLI and node round trip (run now)

Run the round trip in a temporary `AGENT_MESSAGE_HOME` under `/tmp` so no test peers are left in the
user's real `agent-message peers` list (and register the recipient before sending):

```sh
tmp=$(mktemp -d /tmp/am-check-XXXXXX)
AGENT_MESSAGE_HOME="$tmp" agent-message whoami --as check-b
AGENT_MESSAGE_HOME="$tmp" agent-message send check-b "ping" --as check-a
AGENT_MESSAGE_HOME="$tmp" agent-message inbox --as check-b
AGENT_MESSAGE_HOME="$tmp" agent-message node stop
rm -rf "$tmp"
```

Expected:

- `whoami` prints `check-b@<device>`.
- `send` prints `Sent <id> to check-b@<device>. It will be read when the recipient is next active.`
- `inbox` prints an `<agent-message id="..." from="check-a@<device>" ...>` block containing `ping`.
- `node stop` prints `Node stopped.`

### Session-to-session round trip (`[USER]`)

After completing the `[USER]` steps above:

1. Start two sessions (in any installed harness or combination of harnesses). Each session's
   `SessionStart` hook announces its address (for example `app-squat-ocean@laptop`).
2. In session A, ask it to run `agent-message peers` (both sessions appear) and send a message to
   session B.
3. Session B receives the message (immediately if `live`, or at its next activity if `idle`) and
   answers with `agent-message send <from> --reply-to <id> "<text>"`.
4. Session A receives the reply.

## 5. Report to the user

Summarize:

1. **Harnesses set up** (and any legacy manual entries migrated).
2. **Checks verified** (CLI version, node status, each harness's plugin list, CLI round trip).
3. **Steps left for the user** (the `[USER]` items for their harnesses plus the two-session round
   trip).

## Optional: across devices

Messaging across machines requires deploying a private relay and pairing each device. Follow
[docs/relay-deployment.md](relay-deployment.md).

`[USER]` steps for cross-device setup:

- Sign in to Cloudflare and deploy the relay Worker.
- Enter or supply the bootstrap token when running `agent-message relay init`.
- Approve pairing codes on an existing member device with `agent-message devices approve`.

Never print the bootstrap token, private keys, or the contents of `identity.json`.

## Troubleshooting

| Symptom                                            | Fix                                                                                                               |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `bun: command not found` or Bun `< 1.4.4`          | Install or upgrade Bun (`https://bun.sh`) and ensure `~/.bun/bin` is on `PATH`.                                   |
| `agent-message: command not found` in shell        | Add `~/.bun/bin` to your shell profile (`PATH="$HOME/.bun/bin:$PATH"`). Plugin hooks already append `~/.bun/bin`. |
| `claude plugin install` fails cloning over SSH     | Rerun with `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`.                                                                   |
| `agy plugin install` refuses a symlinked folder    | Remove the symlink (`rm ~/.gemini/config/plugins/agent-message`), then rerun `agy plugin install`.                |
| Codex hooks do not fire                            | Trust them once in `/hooks` (CLI) or **Settings > Hooks** (desktop app), then start a new session.                |
| Codex delivers messages twice                      | Remove old `agent-message hook codex` entries from `${CODEX_HOME:-$HOME/.codex}/hooks.json`.                      |
| `agent-message node status` shows an older version | Run `agent-message node stop` then `agent-message node start`.                                                    |

## Update

Update the CLI and restart the background node:

```sh
bun add -g @ricky9w/agent-message
agent-message node stop 2>/dev/null || true
agent-message node start
```

Update each installed plugin:

- **Claude Code:** `claude plugin marketplace update agent-message && claude plugin update agent-message@agent-message`
- **Codex:** `codex plugin marketplace upgrade agent-message && codex plugin add agent-message@agent-message`
- **Antigravity (`agy`):** `agy plugin install https://github.com/ricky9w/agent-message/tree/main/plugins/agent-message`
- **Antigravity App fallback (no `agy`):** rerun the fallback download block from step 3.

## Remove

Remove each installed plugin:

- **Claude Code:** `claude plugin uninstall agent-message@agent-message && claude plugin marketplace remove agent-message`
- **Codex:** `codex plugin remove agent-message@agent-message && codex plugin marketplace remove agent-message`
- **Antigravity (`agy`):** `agy plugin uninstall agent-message`
- **Antigravity App fallback (no `agy`):** `rm -rf ~/.gemini/config/plugins/agent-message`

Stop the node and remove the CLI:

```sh
agent-message node stop 2>/dev/null || true
bun remove -g @ricky9w/agent-message
```

Verify removal by rerunning each harness's `plugin list --json` check and confirming
`agent-message` is no longer listed. Local state remains in `~/.local/state/agent-message` unless
you delete it explicitly.

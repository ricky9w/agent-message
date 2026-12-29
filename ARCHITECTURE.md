# Architecture

agent-message has three kinds of parts: one **node** per device, **harness adapters** that connect
agent sessions to the node, and an optional **relay** that connects nodes on different devices.

```
 device "laptop"                                     device "mini"
┌───────────────────────────────────────┐           ┌──────────────────────────┐
│ agent session                         │           │        session           │
│   │ agent runs CLI      ▲ hooks,      │           │           ▲              │
│   ▼                     │ wake bridge │           │           │              │
│ ┌─────────────────────────────────┐   │           │   ┌───────────────┐      │
│ │ node  (Unix socket, SQLite)     │◀──┼──┐     ┌──┼──▶│     node      │      │
│ └─────────────────────────────────┘   │  │     │  │   └───────────────┘      │
└───────────────────────────────────────┘  │     │  └──────────────────────────┘
                                           ▼     ▼
                                   ┌──────────────────┐
                                   │ relay (optional) │  sees device ids and ciphertext
                                   └──────────────────┘
```

Agents and adapters only ever talk to the node on their own device. Whether a recipient is local or
on another device is the node's concern, so sending and receiving look the same in both cases.

## Repository layout

| Path                    | Contents                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`     | Types and cryptography shared by the node and the relay: addresses, messages, device keys, the roster, envelopes, request signing. Runs in Bun and in the Workers runtime.  |
| `packages/cli`          | The `agent-message` program: the CLI, the node, and the harness adapters.                                                                                                   |
| `packages/relay`        | The relay: a Cloudflare Worker with one SQLite-backed Durable Object.                                                                                                       |
| `plugins/agent-message` | The multi-harness plugin for Claude Code, Codex, and Antigravity: manifests, hooks, the Claude Code channel entry, the Antigravity App sidecar entry, and the shared skill. |
| `e2e`                   | End-to-end test with a real relay and two nodes.                                                                                                                            |

## The node

One background process per device and user (`packages/cli/src/server.ts`, `packages/cli/src/node.ts`).
It starts on demand the first time anything needs it and listens on a Unix socket in its home
directory (`$AGENT_MESSAGE_HOME`, by default `~/.local/state/agent-message`). It holds its SQLite
database with an exclusive lock, so a second node on the same home exits immediately.

**Agents.** An agent is a harness session, identified by harness name and session id, with a name
that is unique on the device and stays with the session. The name comes from `AGENT_MESSAGE_NAME`, or
is the working directory and two words picked by a hash of the harness and session id, so a session
that was forgotten gets the same name when it is resumed. An open session never loses its name to
another one. A new session may request a name that an ended session held and thereby inherit its
undelivered mail.

**When a session ends.** The harness says so (`end`), or the process it ran in is gone, which the node
checks every minute. An `end` for an attached session takes effect when the attachment closes.
Hooks run beside their harness, so one may arrive after the `end`: from then on only registering or
attaching opens the session again, and its mail waits until then. A
harness process that moves on to another session (`/clear`, resume) takes its attachment along, and
the name too if the new session has none yet. The node recognises this by the process that reports the
new session; a harness started from within a session is another process. An adapter that reconnects is
attached to the session its process runs now.
Servers such as `agy acp` and the Codex app server hold several sessions, which end only with the
server. The conversations of the Antigravity App outlive its process, so that process is not recorded;
the sidecar reports which of them are over. A session whose process is not known expires seven days
after it last registered.

**What is stored.** Agents, their inboxes, envelopes waiting for the relay, and the device roster.
An agent's harness process is recorded when the session registers.
Who is connected and which sessions are busy is kept in memory only: none of it needs to survive a
restart, and writing it would turn every connection change into disk activity.

**Delivery.** A message is delivered when the receiving session asks for its mail, and only then is
it marked delivered. Sessions ask through their hooks at natural points of a turn. A push to a
harness is never treated as delivery, because a harness may drop it without saying so. Adapters that
write incoming messages to a session's transcript asynchronously can `peek` waiting messages and
`ack` each id once the transcript holds it, so undelivered messages survive restarts until committed.

**Waking.** A session that is idle does not ask. If an adapter holds a connection to the node for
that session (an _attachment_), the node sends it a wake event, and the adapter prompts the session,
which then collects its mail as usual. The node considers a session busy from its last hook activity
until a hook reports the turn ending with nothing left to read, or for ten minutes at most, and does
not wake busy sessions.

**Quiet messages.** A message sent with `--quiet` is for information only. It causes a notice event instead of
a wake event, and a turn that ends with nothing but quiet messages waiting is allowed to end. Adapters that
write to the transcript themselves `peek` on a notice, record the messages marked `quiet` without starting a
turn, and `ack` them. The channel and the sidecar have no way to do that and ignore the notice for a session,
which then collects the messages through its hooks when it is next active.

**One attachment per agent.** A newer attachment replaces the older one, which is told that it was
superseded and must not attach again.

## Harness adapters

An adapter is the part that knows one harness. All three adapter entry points below live in
`packages/cli` and are wired to Claude Code, Codex, and Antigravity by `plugins/agent-message`.

**Hooks** (`packages/cli/src/hook.ts`). Each harness invokes `agent-message hook <harness>`:

- **Claude Code and Codex** run hooks at `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`,
  and `SessionEnd`. `SessionStart` registers the session and injects its address; the others collect
  waiting mail and return it as `additionalContext`, and at `Stop` waiting mail blocks stopping so
  the session continues with the messages. Hooks inside subagents (`agent_id` present) are ignored.
- **Antigravity (App and CLI)** runs native protojson hooks at `SessionStart`, `PreInvocation`, and
  `Stop`. There is no `SessionEnd`. A `PreInvocation` registers a conversation again that the sidecar
  reported as over, since the user may continue one after unarchiving it.
  Subagents (`rootConversationId !== conversationId`) are ignored.

**Channel** (`packages/cli/src/channel.ts`). A minimal MCP server over stdio that declares Claude
Code's channel capability. It attaches to the node and turns wake events into channel notifications.
It carries no message content and offers no tools.

**Sidecar** (`packages/cli/src/sidecar.ts`). A background process (`agent-message sidecar`) run by
the Antigravity App from `plugins/agent-message/sidecars/bridge/sidecar.json`. It watches active
Antigravity sessions via `sessions`, keeps an attachment open for each eligible conversation to wake
it when idle, ends the agents of archived and deleted ones, and registers an `agy` bridge agent that starts new top-level GUI conversations on
demand and archives those it started when an agent asks.

**Identity.** Harnesses export their session id to the commands an agent runs
(`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `ANTIGRAVITY_CONVERSATION_ID`), which is how the CLI
knows who is sending. An outer multi-session harness exports `AGENT_MESSAGE_HARNESS` and
`AGENT_MESSAGE_SESSION`, which take precedence over inner harness variables, suppress inner hooks
and channel servers, and refuse sessions the outer adapter has not registered. In-process harness
adapters talk to `node.sock` through `@ricky9w/agent-message/client`. Claude Code's channel server
keeps the session id it was started with, so only the session-start hook tells the node that the process
has moved on to another session.

## The network

Optional (`packages/cli/src/network.ts`, `packages/cli/src/link.ts`). A _network_ is a set of
devices that trust each other, recorded in a **roster**: an append-only log of signed entries, each
adding or revoking a device. The first entry founds the network and its hash is the network id;
every later entry is signed by a device that was a member at that point. Every device verifies the
whole log itself.

Each device has two key pairs, one for signing and one for encryption. A device's id is a hash of
its public keys.

A node keeps one WebSocket to the relay. Over it, devices exchange **envelopes**: a payload signed
by the sending device and encrypted to the receiving device. Payloads are either a message for an
agent, or the sender's current list of agents, which is how `agent-message peers` knows about
agents elsewhere.

A message for another device is sealed, stored in the sender's outbox, and removed when the relay
confirms it has it. The relay keeps it until the receiving node confirms it stored the message.

## The relay

A Cloudflare Worker that forwards every request to a single Durable Object (`packages/relay`). It

- keeps the roster and accepts new entries only if they are valid and signed by a member,
- authenticates each request and connection by the device's signature,
- holds pairing requests from devices waiting to be approved,
- queues envelopes for devices that are offline and forwards them to devices that are connected.

It cannot read envelopes and cannot forge roster entries. It can see which device talks to which,
when, and how much, and it can withhold or delay envelopes.

## What to read next

[docs/protocol.md](docs/protocol.md) specifies each of these interfaces.

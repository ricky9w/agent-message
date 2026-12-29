import { beforeEach, expect, test } from "bun:test";
import { createIdentity } from "@agent-message/protocol";
import type { AttachEvent, ProcessRef } from "../src/api.ts";
import { Node } from "../src/node.ts";
import { Store } from "../src/store.ts";

const MINUTE = 60_000;
let now: number;
let node: Node;
let store: Store;
let running: Map<number, ProcessRef>;

beforeEach(async () => {
  now = 1_000_000;
  // Something always runs, at least the node itself.
  running = new Map([[9999, { pid: 9999, startedAt: 0 }]]);
  store = new Store(":memory:");
  node = new Node(
    store,
    await createIdentity("mac"),
    () => now,
    () => running,
  );
});

const claude = (session: string, extra: object = {}) => ({ harness: "claude", session, cwd: "/work/app", ...extra });

/** Starts a harness process and returns its reference. */
function start(pid: number): ProcessRef {
  const process = { pid, startedAt: now };
  running.set(pid, process);
  return process;
}

const names = () => node.peers().peers.map((peer) => peer.name);

/** Attaches a recording channel for a session. */
function attach(session: string, pid: number, name?: string) {
  const events: AttachEvent[] = [];
  let closed = false;
  const attachment = {
    pid,
    send: (event: AttachEvent) => void events.push(event),
    close: () => {
      closed = true;
    },
  };
  const { agent, detach } = node.attach(claude(session, name ? { name } : {}), attachment);
  return {
    agent,
    detach,
    events,
    wakes: () => events.filter((event) => event.type === "wake").length,
    closed: () => closed,
  };
}

test("a session gets a name from its directory and keeps it", () => {
  const { name } = node.register(claude("abcd-1234"));
  expect(name).toMatch(/^app-[a-z]{3,5}-[a-z]{3,5}$/);
  expect(node.register(claude("abcd-1234", { cwd: "/elsewhere", name: "other" })).name).toBe(name);
  expect(node.whoami({ harness: "claude", session: "abcd-1234" })).toEqual({ address: `${name}@mac` });
  // The words come from the harness and the whole session id, not from the start of it.
  expect(node.register(claude("abcd-9999")).name).not.toBe(name);
  expect(node.register({ harness: "codex", session: "abcd-1234", cwd: "/work/app" }).name).not.toBe(name);
});

test("a resumed session gets its name back, even if its agent was forgotten", () => {
  const { name } = node.register(claude("s1"));
  node.end("claude", "s1");
  expect(store.agent(name)).toBeUndefined();
  expect(node.register(claude("s1")).name).toBe(name);
});

test("an automatic name that is in use is replaced by another pair of words", () => {
  const { name } = node.register(claude("s1"));
  node.end("claude", "s1");
  node.register(claude("other", { name }));
  const next = node.register(claude("s1")).name;
  expect(next).toMatch(/^app-[a-z]+-[a-z]+$/);
  expect(next).not.toBe(name);
});

test("a requested name passes on from a session that ended, never from an open one", async () => {
  const first = node.register(claude("s1", { name: "reviewer", process: start(10) }));
  await node.send({ as: "boss" }, "reviewer", "review this");
  // Open but without a channel is enough to keep the name, against any harness.
  const codex = { harness: "codex", session: "c1", cwd: "/work/app", name: "reviewer" };
  expect(() => node.register(claude("s2", { name: "reviewer" }))).toThrow("another open session");
  expect(() => node.register(codex)).toThrow("another open session");
  expect(node.register(claude("s1")).name).toBe(first.name);

  // The holder's process is gone: a new session takes the name and inherits the waiting mail.
  running.delete(10);
  node.register(claude("s2", { name: "reviewer" }));
  expect(node.take({ harness: "claude", session: "s2" }).map((message) => message.body)).toEqual(["review this"]);
  expect(() => node.register(claude("s4", { name: "Not Valid" }))).toThrow("Invalid agent name");
});

test("messages are delivered once, in order, to whoever asks as the recipient", async () => {
  node.register(claude("s1", { name: "bob" }));
  const first = await node.send({ as: "alice" }, "bob", "one");
  await node.send({ as: "alice" }, "bob@mac", "two", { replyTo: first.id });
  expect(first).toMatchObject({ to: "bob@mac", recipient: "idle" });

  const messages = node.take({ as: "bob" });
  expect(messages.map((message) => message.body)).toEqual(["one", "two"]);
  expect(messages[1]).toMatchObject({ from: "alice@mac", to: "bob@mac", replyTo: first.id, sentAt: now });
  expect(node.take({ as: "bob" })).toEqual([]);
});

test("sending is refused for bad input and unreachable recipients", async () => {
  node.register(claude("s1", { name: "bob" }));
  const send = (to: string, body = "hi") => node.send({ as: "alice" }, to, body);
  await expect(send("nobody")).rejects.toThrow("No agent named");
  await expect(send("alice")).rejects.toThrow("cannot message itself");
  await expect(send("Bad Address")).rejects.toThrow("Invalid address");
  await expect(send("bob", "  ")).rejects.toThrow("empty");
  await expect(send("bob", "x".repeat(64 * 1024 + 1))).rejects.toThrow("exceeds");
  await expect(send("bob@elsewhere")).rejects.toThrow("not part of a network");
  await expect(node.send({}, "bob", "hi")).rejects.toThrow("Cannot tell which agent");

  await send("bob");
  node.end("claude", "s1");
  await expect(send("bob")).rejects.toThrow("has ended");
});

test("an idle attached session is woken; a busy one is left to its hooks", async () => {
  node.register(claude("s1", { name: "bob" }));
  const bob = attach("s1", 10);
  const self = { harness: "claude", session: "s1" };
  expect(bob.events).toEqual([{ type: "attached", address: "bob@mac" }]);

  // Idle: woken, and the message stays until the session collects it.
  expect(await node.send({ as: "alice" }, "bob", "one")).toMatchObject({ recipient: "live" });
  expect(bob.events.at(-1)).toEqual({ type: "wake", pending: 1 });
  expect(node.take(self, "active")).toHaveLength(1);

  // Mid-turn: no wake, the next hook picks it up.
  await node.send({ as: "alice" }, "bob", "two");
  expect(bob.wakes()).toBe(1);
  // Ending a turn with mail keeps the session busy; ending with none makes it idle again.
  expect(node.take(self, "ending")).toHaveLength(1);
  await node.send({ as: "alice" }, "bob", "three");
  expect(bob.wakes()).toBe(1);
  expect(node.take(self, "ending")).toHaveLength(1);
  expect(node.take(self, "ending")).toHaveLength(0);
  await node.send({ as: "alice" }, "bob", "four");
  expect(bob.wakes()).toBe(2);
});

test("a session that stopped reporting is treated as idle after ten minutes", async () => {
  node.register(claude("s1", { name: "bob" }));
  const bob = attach("s1", 10);
  node.take({ harness: "claude", session: "s1" }, "active");

  now += 10 * MINUTE - 1;
  await node.send({ as: "alice" }, "bob", "one");
  expect(bob.wakes()).toBe(0);
  now += 1;
  await node.send({ as: "alice" }, "bob", "two");
  expect(bob.events.at(-1)).toEqual({ type: "wake", pending: 2 });
});

test("a message for an awake recipient is refused only if the recipient is idle", async () => {
  const send = (to: string, options = {}) => node.send({ as: "alice" }, to, "hi", { awake: true, ...options });
  const bob = attach("s1", 10, "bob");
  node.register(claude("s2", { name: "carol" }));
  node.register(claude("s3", { name: "dave" }));
  node.register(claude("s4", { name: "elsewhere", cwd: "/work/other" }));
  node.take({ harness: "claude", session: "s4" }, "active");

  expect(await send("bob")).toMatchObject({ recipient: "live", harness: "claude" });
  // Without a channel, a session in the middle of a turn still collects its mail.
  node.take({ harness: "claude", session: "s2" }, "active");
  expect(await send("carol")).toMatchObject({ recipient: "working" });

  const refusal = await send("dave").catch((error: Error & { code: string }) => error);
  expect(refusal).toMatchObject({ code: "recipient_idle" });
  const { message } = refusal as Error;
  expect(message).toContain("--idle");
  expect(message).toContain("bob@mac (claude, live)");
  expect(message).toContain("carol@mac (claude, working)");
  expect(message).not.toContain("elsewhere");
  expect(node.peek({ as: "dave" })).toEqual([]);
  expect(await send("dave", { awake: false })).toMatchObject({ recipient: "idle" });
  bob.detach();
});

test("a recipient whose process is gone is reported as ended, not as idle", async () => {
  node.register(claude("s1", { name: "bob", process: start(10) }));
  await node.send({ as: "alice" }, "bob", "first");
  running.delete(10);
  await expect(node.send({ as: "alice" }, "bob", "second")).rejects.toThrow("has ended");
});

test("mail that arrived before attaching wakes the session at once", async () => {
  node.register(claude("s1", { name: "bob" }));
  await node.send({ as: "alice" }, "bob", "early");
  expect(attach("s1", 10).events.at(-1)).toEqual({ type: "wake", pending: 1 });
});

test("a second channel for the same session supersedes the first, which may not come back", () => {
  const first = attach("s1", 10, "bob");
  const second = attach("s1", 10, "bob");
  expect(first.events.at(-1)).toEqual({ type: "superseded" });
  expect(first.closed()).toBe(true);
  // The first one detaching late must not take the second one down with it.
  first.detach();
  expect(node.peers().peers).toMatchObject([{ name: "bob", online: true }]);
  second.detach();
  expect(node.peers().peers).toMatchObject([{ name: "bob", online: false }]);
});

test("a channel follows its harness process to a new session", async () => {
  const channel = attach("s1", 4242, "bob");
  // /clear: the old session ends, and the same process reports one the node has not seen.
  node.end("claude", "s1");
  expect(node.register(claude("s2", { process: start(4242) })).name).toBe("bob");
  expect(node.whoami({ harness: "claude", session: "s2" })).toEqual({ address: "bob@mac" });
  await node.send({ as: "alice" }, "bob", "still here");
  expect(channel.wakes()).toBe(1);

  // --resume: the process turns out to be an existing session; the channel moves to it and the placeholder goes.
  node.register(claude("old", { name: "veteran" }));
  const resumed = attach("startup-id", 5151);
  expect(node.register(claude("old", { process: start(5151) })).name).toBe("veteran");
  await node.send({ as: "alice" }, "veteran", "welcome back");
  expect(resumed.wakes()).toBe(1);
  expect(names()).not.toContain(resumed.agent.name);

  // The end that was reported before the move does not catch up with the new session.
  channel.detach();
  expect(names()).toContain("bob");
});

test("a process without a channel also has one session at a time", () => {
  const agy = (session: string, extra = {}) => ({ harness: "antigravity", session, cwd: "/work/app", ...extra });
  const process = start(10);
  node.register(agy("c1", { name: "reviewer", process }));
  // A new conversation in the same process, whose harness does not report the end of the old one.
  expect(node.register(agy("c2", { name: "reviewer", process })).name).toBe("reviewer");
  expect(names()).toEqual(["reviewer"]);
});

test("sessions of a server process live side by side and end with it", () => {
  const agy = (session: string) => ({ harness: "antigravity", session, cwd: "/work/app" });
  const process = { ...start(10), shared: true };
  const both = [node.register({ ...agy("c1"), process }).name, node.register({ ...agy("c2"), process }).name];
  expect(names().sort()).toEqual(both.sort());
  running.delete(10);
  node.reap();
  expect(names()).toEqual([]);
});

test("attaching again is no activity", () => {
  node.register(claude("s1", { name: "bob" }));
  const registered = now;
  now += 60 * MINUTE;
  attach("s1", 10);
  expect(node.peers().peers[0]).toMatchObject({ name: "bob", online: true, activeAt: registered });
});

test("a channel that reconnects finds the session its process has moved on to", async () => {
  const channel = attach("s1", 4242, "bob");
  node.end("claude", "s1");
  node.register(claude("s2", { process: start(4242) }));
  // The node restarts: the channel comes back and still names the session it was started with.
  channel.detach();
  const back = attach("s1", 4242);
  expect(back.agent).toMatchObject({ name: "bob", session: "s2" });
  expect(names()).toEqual(["bob"]);
  await node.send({ as: "alice" }, "bob", "hello");
  expect(back.wakes()).toBe(1);
});

test("a harness started by an attached session leaves that session its name and channel", async () => {
  const parent = attach("parent", 100);
  const child = node.register(claude("child", { process: start(200) }));
  expect(child.name).not.toBe(parent.agent.name);
  expect(node.register(claude("parent", { process: start(100) })).name).toBe(parent.agent.name);
  await node.send({ as: "alice" }, parent.agent.name, "still yours");
  expect(parent.wakes()).toBe(1);
  node.end("claude", "child");
  expect(names()).toEqual(expect.arrayContaining([parent.agent.name]));
  expect(names()).not.toContain(child.name);
});

test("an end reported while attached takes effect when the channel closes", () => {
  const bob = attach("s1", 10, "bob");
  node.end("claude", "s1");
  expect(names()).toEqual(["bob"]);
  bob.detach();
  expect(names()).toEqual([]);

  // Unless the session turns out to go on.
  const again = attach("s1", 10, "bob");
  node.end("claude", "s1");
  node.register(claude("s1"));
  again.detach();
  expect(names()).toEqual(["bob"]);
});

test("a hook that arrives after the end of its session does not bring it back or take its messages", async () => {
  const caller = { harness: "claude", session: "s1", cwd: "/work/app" };
  const { name } = node.register(claude("s1", { process: start(1) }));
  await node.send({ as: "alice" }, name, "for later");
  node.end("claude", "s1");
  expect(() => node.take(caller, "active")).toThrow("has ended");
  expect(names()).toEqual(["alice"]);
  await expect(node.send({ as: "alice" }, name, "hello")).rejects.toThrow("has ended");

  // Resumed, it has its messages.
  expect(node.register(claude("s1", { process: start(2) })).name).toBe(name);
  expect(node.take(caller, "active").map((message) => message.body)).toEqual(["for later"]);
  expect(names()).toContain(name);
});

test("a hook of a session that its process has left does not list that session again", () => {
  const { name } = node.register(claude("s1", { process: start(1) }));
  node.end("claude", "s1");
  node.register(claude("s2", { process: running.get(1) }));
  expect(() => node.take({ harness: "claude", session: "s1", cwd: "/work/app" }, "ending")).toThrow("has ended");
  expect(node.peers().peers).toHaveLength(1);
  expect(names()).not.toContain(name);
});

test("a command that outlives its session sends in its name without bringing it back", async () => {
  const { name } = node.register(claude("s1"));
  node.register(claude("s2", { name: "bob" }));
  node.end("claude", "s1");
  await node.send({ harness: "claude", session: "s1", cwd: "/work/app" }, "bob", "done");
  expect(node.take({ as: "bob" })[0]).toMatchObject({ from: `${name}@mac`, body: "done" });
  expect(names()).toEqual(["bob"]);
});

test("an ended session whose channel attaches again collects its messages", async () => {
  const bob = attach("s1", 10, "bob");
  node.end("claude", "s1");
  await node.send({ as: "alice" }, "bob", "hello");
  expect(() => node.take({ harness: "claude", session: "s1" })).toThrow("has ended");
  bob.detach();
  expect(attach("s1", 10).agent.name).toBe("bob");
  expect(node.take({ harness: "claude", session: "s1" })).toHaveLength(1);
});

test("a session ends with its harness process, also if the process id was reused", async () => {
  const killed = node.register(claude("killed", { process: start(1) }));
  const reused = node.register(claude("reused", { process: start(2) }));
  const alive = node.register(claude("alive", { process: start(3) }));
  const unknown = node.register(claude("unknown"));
  const attached = attach("attached", 4);
  node.register(claude("attached", { process: start(4) }));
  await node.send({ as: "alice" }, killed.name, "for later");

  running.delete(1);
  running.delete(4);
  now += MINUTE;
  start(2);
  node.reap();
  expect(names().sort()).toEqual(["alice", alive.name, attached.agent.name, unknown.name].sort());

  // Resumed in another process, it has its name and its mail again, and is not ended for the old process.
  expect(node.register(claude("killed", { process: start(5) })).name).toBe(killed.name);
  node.reap();
  expect(node.take({ harness: "claude", session: "killed" }).map((message) => message.body)).toEqual(["for later"]);
  expect(names()).not.toContain(reused.name);
});

test("a session that still runs keeps its place and its name for as long as it does", () => {
  node.register(claude("s1", { name: "bob", process: start(1) }));
  now += 40 * 24 * 60 * MINUTE;
  node.prune();
  expect(names()).toEqual(["bob"]);
  expect(() => node.register(claude("s2", { name: "bob" }))).toThrow("another open session");
});

test("a name used in a terminal gives way to a session", () => {
  node.whoami({ as: "reviewer" });
  expect(node.register(claude("s1", { name: "reviewer" })).name).toBe("reviewer");
});

test("a session that takes a name does not count as busy because its predecessor was", async () => {
  node.register(claude("s1", { name: "bob" }));
  node.take({ harness: "claude", session: "s1" }, "active");
  node.end("claude", "s1");
  const next = attach("s2", 10, "bob");
  await node.send({ as: "alice" }, "bob", "hello");
  expect(next.wakes()).toBe(1);
});

test("nothing ends when the process list cannot be read", () => {
  const { name } = node.register(claude("s1", { process: start(1) }));
  running.clear();
  node.reap();
  expect(names()).toEqual([name]);
});

test("peers lists open and attached sessions only", () => {
  node.register(claude("s1", { name: "kept" }));
  node.register(claude("s2", { name: "ended-unused" }));
  node.register(claude("s3", { name: "ended-with-mail" }));
  node.send({ as: "alice" }, "ended-with-mail", "hi");
  node.end("claude", "s2");
  node.end("claude", "s3");
  const live = attach("s4", 10, "live");
  expect(node.peers().peers.map((peer) => `${peer.address} ${peer.online}`)).toEqual([
    "alice@mac false",
    "kept@mac false",
    "live@mac true",
  ]);

  now += 8 * 24 * 60 * MINUTE;
  expect(node.peers().peers.map((peer) => peer.name)).toEqual(["live"]);
  live.detach();
});

test("peers tell when they were last active", () => {
  node.register(claude("s1", { name: "bob" }));
  const activeAt = () => node.peers().peers[0]?.activeAt;
  expect(activeAt()).toBe(now);
  now += MINUTE;
  node.take({ harness: "claude", session: "s1" }, "active");
  expect(activeAt()).toBe(now);
  expect(node.peers().peers[0]).toMatchObject({ state: "working", online: false });
});

test("peek reads without marking delivered or suppressing wake; ack confirms named ids", async () => {
  const bob = attach("s1", 10, "bob");
  const self = { harness: "claude", session: "s1" };
  const first = await node.send({ as: "alice" }, "bob", "one");
  const second = await node.send({ as: "alice" }, "bob", "two");
  expect(bob.wakes()).toBe(2);

  // Repeated peek returns both messages in order and never sets busyUntil.
  expect(node.peek(self).map((m) => m.body)).toEqual(["one", "two"]);
  expect(node.peek(self).map((m) => m.body)).toEqual(["one", "two"]);

  // A third message still wakes bob because peek did not mark bob busy.
  const third = await node.send({ as: "alice" }, "bob", "three");
  expect(bob.wakes()).toBe(3);

  // Another agent cannot ack bob's messages.
  expect(node.ack({ as: "alice" }, [first.id])).toBe(0);

  // Partial ack marks only the confirmed ids; repeating an ack is a no-op.
  expect(node.ack(self, [first.id])).toBe(1);
  expect(node.ack(self, [first.id, "missing-id"])).toBe(0);
  expect(node.peek(self).map((m) => m.body)).toEqual(["two", "three"]);

  expect(node.ack(self, [second.id, third.id])).toBe(2);
  expect(node.peek(self)).toEqual([]);
  expect(node.take(self)).toEqual([]);
});

test("a quiet message is announced without waking the session; an adapter peeks and acks it", async () => {
  const bob = attach("s1", 10, "bob");
  const self = { harness: "claude", session: "s1" };
  const { id, recipient } = await node.send({ as: "alice" }, "bob", "release is live", { quiet: true });
  expect(recipient).toBe("live");
  expect(bob.events.slice(1)).toEqual([{ type: "notice", pending: 1 }]);
  expect(node.peek(self)).toMatchObject([{ id, body: "release is live", quiet: true }]);

  // It does not make the session count as busy: a normal message still wakes it, and does not carry the field.
  const loud = await node.send({ as: "alice" }, "bob", "release failed", { quiet: false });
  expect(bob.events.slice(2)).toEqual([{ type: "wake", pending: 2 }]);
  expect(node.peek(self)[1]).not.toHaveProperty("quiet");

  // Nor does a quiet message wake it when a normal one is still unread.
  const second = await node.send({ as: "alice" }, "bob", "all done", { quiet: true });
  expect(bob.events.slice(3)).toEqual([{ type: "notice", pending: 3 }]);

  expect(node.ack(self, [id, loud.id, second.id])).toBe(3);
  expect(node.peek(self)).toEqual([]);
});

test("quiet messages do not keep a turn from ending and are read in the next one", async () => {
  const bob = attach("s1", 10, "bob");
  const self = { harness: "claude", session: "s1" };
  const bodies = (turn: "active" | "ending") => node.take(self, turn).map((message) => message.body);
  node.take(self, "active");
  await node.send({ as: "alice" }, "bob", "one", { quiet: true });
  expect(bob.events.at(-1)).toEqual({ type: "notice", pending: 1 });
  expect(bodies("ending")).toEqual([]);

  // The session went idle, so a normal message wakes it, and it gets both.
  await node.send({ as: "alice" }, "bob", "two");
  expect(bob.events.at(-1)).toEqual({ type: "wake", pending: 2 });
  expect(bodies("active")).toEqual(["one", "two"]);

  // While it is working, it reads quiet messages like any other.
  await node.send({ as: "alice" }, "bob", "three", { quiet: true });
  expect(bodies("active")).toEqual(["three"]);

  // A turn that goes on for a normal message takes the quiet ones along.
  await node.send({ as: "alice" }, "bob", "four", { quiet: true });
  await node.send({ as: "alice" }, "bob", "five");
  expect(bodies("ending")).toEqual(["four", "five"]);
  expect(bob.wakes()).toBe(1);
});

test("quiet mail that arrived before attaching is announced, and wakes only together with normal mail", async () => {
  node.register(claude("s1", { name: "bob" }));
  await node.send({ as: "alice" }, "bob", "one", { quiet: true });
  expect(attach("s1", 10).events.slice(1)).toEqual([{ type: "notice", pending: 1 }]);
  await node.send({ as: "alice" }, "bob", "two");
  expect(attach("s1", 10).events.slice(1)).toEqual([{ type: "wake", pending: 2 }]);
});

test("a quiet message to an idle recipient is refused like any other", async () => {
  node.register(claude("s1", { name: "bob" }));
  const send = node.send({ as: "alice" }, "bob", "hi", { quiet: true, awake: true });
  await expect(send).rejects.toThrow("is idle");
});

test("managed callers resolve only registered open sessions and cannot spoof --as", async () => {
  const main = { harness: "host-app", session: "main-1", managed: true };
  const thread = { harness: "host-app", session: "thread-9", managed: true };

  // Attach only the primary session.
  const { detach } = node.attach(
    { harness: "host-app", session: "main-1", cwd: "/work", name: "host-app" },
    { pid: 0, send: () => {}, close: () => {} },
  );

  // Main session resolves cleanly, including with --as naming itself.
  expect(node.whoami(main)).toEqual({ address: "host-app@mac" });
  expect(node.whoami({ ...main, as: "host-app" })).toEqual({ address: "host-app@mac" });

  // Main session cannot act under a different --as name.
  expect(() => node.whoami({ ...main, as: "someone-else" })).toThrow('cannot act as "someone-else"');

  // Unregistered managed sessions are refused across every caller RPC without registering.
  const refused = "Ask the session that started it, or the user, to pass the message on.";
  for (const call of [
    () => node.whoami(thread),
    () => node.whoami({ ...thread, as: "host-app" }),
    () => node.take(thread),
    () => node.peek(thread),
    () => node.ack(thread, ["m1"]),
  ]) {
    expect(call).toThrow(refused);
  }
  await expect(node.send(thread, "host-app", "hi")).rejects.toThrow(refused);
  await expect(node.send({ ...thread, as: "host-app" }, "host-app", "hi")).rejects.toThrow(refused);
  expect(node.peers().peers.map((peer) => peer.name)).toEqual(["host-app"]);

  // Once detached and ended, even the previously registered managed session is refused.
  detach();
  node.end("host-app", "main-1");
  expect(() => node.whoami(main)).toThrow(refused);
});

test("an attachment is never migrated across different harnesses or pid 0", async () => {
  const events: AttachEvent[] = [];
  node.attach(
    { harness: "host-app", session: "main-1", cwd: "/work", name: "host-app" },
    { pid: 4242, send: (event) => void events.push(event), close: () => {} },
  );
  // Not even a Claude session that reports the host's own process takes over host-app's attachment.
  const inner = node.register(claude("inner-1", { process: start(4242) }));
  expect(inner.name).not.toBe("host-app");
  await node.send({ as: "alice" }, "host-app", "still attached");
  expect(events.at(-1)).toEqual({ type: "wake", pending: 1 });
});

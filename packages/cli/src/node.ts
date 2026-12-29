import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  type AgentInfo,
  formatAddress,
  type Identity,
  isName,
  MAX_BODY_BYTES,
  type Message,
  parseAddress,
  toName,
} from "@agent-message/protocol";
import {
  type AgentState,
  type Api,
  ApiError,
  type AttachEvent,
  type Caller,
  type HarnessProcess,
  type Peer,
  type ProcessRef,
  type Session,
} from "./api.ts";
import { Network } from "./network.ts";
import { isRunning, isSame, listProcesses } from "./processes.ts";
import type { Agent, Store } from "./store.ts";
import { WORDS } from "./words.ts";

/** How long after registering a session is listed as a peer if the node cannot tell whether it still exists. */
const LISTED_MS = 7 * 24 * 60 * 60 * 1000;

/** `seenAt` is only rewritten when it is older than this, so routine calls do not touch the disk. */
const SEEN_REFRESH_MS = 10 * 60 * 1000;

/** How long after its last sign of activity a session is still assumed to be mid-turn. */
const BUSY_MS = 10 * 60 * 1000;

/** How many other sessions an error suggests when the recipient is not awake. */
const SUGGESTIONS = 5;

/** A live connection to a harness session, through which the session can be woken. */
export type Attachment = {
  /** Process id of the harness, used to recognise hooks of the same process. 0 if it serves many sessions. */
  pid: number;
  send(event: AttachEvent): void;
  close(): void;
};

/**
 * The per-device hub: knows the local agents, keeps their inboxes, pushes to attached sessions,
 * and hands messages for other devices to the network.
 */
export class Node {
  /** Who is attached right now. Deliberately not persisted. */
  private readonly attachments = new Map<string, Attachment>();
  /** Until when each agent is assumed to be mid-turn, and so will collect messages by itself. */
  private readonly busyUntil = new Map<string, number>();
  /** When each agent last showed activity since the node started. Older activity is in `seenAt`. */
  private readonly activeAt = new Map<string, number>();
  /** Attached agents whose session was reported as ended. The report takes effect when the attachment closes. */
  private readonly ending = new Set<string>();
  /**
   * Sessions reported as ended. Hooks run beside their harness, so one that was sent before the end may arrive
   * after it. Only registering or attaching opens such a session again.
   */
  private readonly ended = new Set<string>();
  readonly network: Network;

  constructor(
    private readonly store: Store,
    identity: Identity,
    private readonly now: () => number = Date.now,
    private readonly processes: () => ReadonlyMap<number, ProcessRef> = listProcesses,
  ) {
    this.network = new Network(
      store,
      identity,
      { receive: (message) => this.receive(message), agents: () => this.agentInfos() },
      now,
    );
  }

  get device(): string {
    return this.network.device.name;
  }

  /**
   * Records that a harness session exists and returns its agent. A session keeps its name for life;
   * a new session may ask for a name, which it gets unless an open session holds it.
   */
  register({ harness, session, cwd, name, process }: Session & { process?: HarnessProcess }): Agent {
    this.ended.delete(sessionKey(harness, session));
    let agent = this.store.agentBySession(harness, session);
    // A harness process that had another session moved on to this one, and takes its channel along.
    const previous = process && !process.shared ? this.agentOfProcess(harness, process) : undefined;
    if (previous && previous.name !== agent?.name) {
      const attachment = this.attachments.get(previous.name);
      this.attachments.delete(previous.name);
      this.ending.delete(previous.name);
      this.busyUntil.delete(previous.name);
      if (agent) this.finish(previous.name);
      else agent = previous;
      if (attachment) this.attachments.set(agent.name, attachment);
    }

    const now = this.now();
    // What is known about the process holds until the session ends; one that comes back may run in another.
    const owner = process
      ? { pid: process.pid, startedAt: process.startedAt }
      : agent?.open
        ? agent.process
        : undefined;
    const next: Agent = {
      name: agent?.name ?? this.pickName(harness, session, cwd, name),
      harness,
      session,
      cwd,
      open: true,
      seenAt: now,
      ...(owner ? { process: owner } : {}),
    };
    this.ending.delete(next.name);
    const moved = owner?.pid !== agent?.process?.pid || owner?.startedAt !== agent?.process?.startedAt;
    const changed = !agent || agent.session !== session || agent.cwd !== cwd || !agent.open;
    if (changed || moved || now - agent!.seenAt > SEEN_REFRESH_MS) this.store.saveAgent(next);
    if (changed) this.network.announce();
    return next;
  }

  /**
   * Marks a session as ended. While it has a channel this waits for the channel to close: the harness process
   * may be moving on to another session, which then takes over the name together with the channel.
   */
  end(harness: string, session: string): void {
    this.ended.add(sessionKey(harness, session));
    const agent = this.store.agentBySession(harness, session);
    if (!agent) return;
    if (this.attachments.has(agent.name)) this.ending.add(agent.name);
    else {
      this.finish(agent.name);
      this.network.announce();
    }
  }

  /** Ends the sessions whose harness process is gone, for harnesses that were killed or do not report an end. */
  reap(): void {
    const candidates = this.store
      .agents()
      .filter((agent) => agent.open && agent.process && !this.attachments.has(agent.name));
    if (!candidates.length) return;
    const processes = this.processes();
    // An empty list means that `ps` failed, not that nothing runs.
    if (!processes.size) return;
    const gone = candidates.filter((agent) => !isRunning(agent.process!, processes));
    for (const agent of gone) this.finish(agent.name);
    if (gone.length) this.network.announce();
  }

  /** Connects a wake-up channel to a session, replacing any earlier one. Returns the agent and a function that detaches. */
  attach(session: Session, attachment: Attachment): { agent: Agent; detach: () => void } {
    // An adapter that reconnects may still name the session its harness process was started with.
    const current = attachment.pid ? this.agentOfPid(session.harness, attachment.pid) : undefined;
    // Being attached is no activity of the session: after a restart of the node, all adapters come back at once.
    const known = current ?? this.store.agentBySession(session.harness, session.session);
    const agent = known?.open ? known : this.register(session);
    this.ending.delete(agent.name);
    this.ended.delete(sessionKey(agent.harness, agent.session));
    const previous = this.attachments.get(agent.name);
    previous?.send({ type: "superseded" });
    previous?.close();
    this.attachments.set(agent.name, attachment);
    attachment.send({ type: "attached", address: formatAddress(agent.name, this.device) });
    if (!this.wake(agent.name)) this.notice(agent.name);
    this.network.announce();
    return {
      agent,
      detach: () => {
        // Look the attachment up by identity: the agent may have been renamed or superseded meanwhile.
        for (const [name, current] of this.attachments) {
          if (current !== attachment) continue;
          this.attachments.delete(name);
          if (this.ending.delete(name)) this.finish(name);
          this.network.announce();
        }
      },
    };
  }

  whoami(caller: Caller): Api["whoami"]["result"] {
    return { address: formatAddress(this.resolve(caller).name, this.device) };
  }

  /**
   * Sends a message. With `awake`, a recipient that is known to be idle is refused instead of getting it some day.
   * With `quiet`, the recipient is not woken for it.
   */
  async send(
    caller: Caller,
    to: string,
    body: string,
    { replyTo, awake, quiet }: Pick<Api["send"]["params"], "replyTo" | "awake" | "quiet"> = {},
  ): Promise<Api["send"]["result"]> {
    const sender = this.resolve(caller);
    this.activeAt.set(sender.name, this.now());
    if (!body.trim()) throw new ApiError("empty_body", "Message body is empty");
    if (Buffer.byteLength(body) > MAX_BODY_BYTES)
      throw new ApiError("body_too_large", `Message body exceeds ${MAX_BODY_BYTES} bytes`);
    const { agent, device = this.device } = address(to);
    const message: Message = {
      id: crypto.randomUUID(),
      from: formatAddress(sender.name, this.device),
      to: formatAddress(agent, device),
      body,
      ...(replyTo ? { replyTo } : {}),
      ...(quiet ? { quiet: true } : {}),
      sentAt: this.now(),
    };

    if (device !== this.device) {
      const result = await this.network.send(device, agent, message, (recipient) => {
        if (awake && !recipient.online) this.refuseIdle(message, recipient);
      });
      return { id: message.id, to: message.to, ...result };
    }
    if (agent === sender.name) throw new ApiError("self_send", "An agent cannot message itself");
    // Before calling a recipient idle, make sure that it still exists.
    const known = this.store.agent(agent);
    if (known && this.state(known) === "idle") this.reap();
    const recipient = this.store.agent(agent);
    if (!recipient) {
      throw new ApiError(
        "unknown_agent",
        `No agent named "${agent}" on this device; its session may have ended. Run \`agent-message peers\` to see who is reachable.`,
      );
    }
    if (!recipient.open)
      throw new ApiError(
        "agent_ended",
        `The session of "${agent}" has ended. Run \`agent-message peers\` to see who is reachable.`,
      );
    const state = this.state(recipient);
    if (awake && state === "idle") this.refuseIdle(message, recipient);
    this.store.addMessage(agent, message);
    this.push(agent, message);
    return { id: message.id, to: message.to, recipient: state, harness: recipient.harness };
  }

  /**
   * Hands the caller its waiting messages. Delivery always happens this way, by the session asking,
   * so a message is never marked delivered on the strength of a push that the harness may have dropped.
   * A session that has ended gets nothing: its messages wait until it is resumed.
   * Messages handed over as a turn ends make the session carry on, so quiet ones alone wait for its next turn.
   */
  take(caller: Caller, turn?: "active" | "ending"): Message[] {
    if (caller.harness && caller.session && this.ended.has(sessionKey(caller.harness, caller.session)))
      throw new ApiError("session_ended", "This session has ended. Its messages wait until it is resumed.");
    const { name } = this.resolve(caller);
    const messages = turn === "ending" && !this.hasLoudMessages(name) ? [] : this.store.takeMessages(name, this.now());
    this.activeAt.set(name, this.now());
    // A session that is ending its turn with nothing to read goes idle; one that got messages carries on.
    if (turn === "active" || (turn === "ending" && messages.length)) this.busyUntil.set(name, this.now() + BUSY_MS);
    else if (turn === "ending") this.busyUntil.delete(name);
    return messages;
  }

  /** Lists the caller's waiting messages in arrival order without marking them delivered. */
  peek(caller: Caller): Message[] {
    return this.store.peekMessages(this.resolve(caller).name);
  }

  /** Marks the named messages delivered once the caller's harness has persisted them. */
  ack(caller: Caller, ids: readonly string[]): number {
    const { name } = this.resolve(caller);
    this.activeAt.set(name, this.now());
    return this.store.ackMessages(name, ids, this.now());
  }

  peers(): Api["peers"]["result"] {
    const local = this.agentInfos().map(
      (info): Peer => ({
        ...info,
        state: this.state(info),
        address: formatAddress(info.name, this.device),
        device: this.device,
      }),
    );
    return { device: this.device, peers: [...local, ...this.network.peers()] };
  }

  /** Lists active local sessions for one harness, including their harness session ids. */
  sessions(harness: string): Api["sessions"]["result"] {
    const sessions = this.store
      .agents()
      .filter((agent) => agent.harness === harness && this.isOpen(agent))
      .map(({ name, session, cwd, process }) => ({
        name,
        session,
        cwd,
        online: this.attachments.has(name),
        ...(process ? { process } : {}),
      }));
    return { sessions };
  }

  /** Drops expired messages and forgotten agents. */
  prune(): void {
    this.store.prune(this.now(), new Set(this.attachments.keys()));
  }

  close(): void {
    for (const attachment of this.attachments.values()) attachment.close();
    this.attachments.clear();
    this.network.close();
  }

  /** A message from another device arrived for a local agent. */
  private receive(message: Message): void {
    const { agent } = parseAddress(message.to);
    if (!this.store.agent(agent)) return;
    if (this.store.addMessage(agent, message)) this.push(agent, message);
  }

  /** Tells an attached session about a message that was just stored for it. */
  private push(name: string, { quiet }: Message): void {
    if (quiet) this.notice(name);
    else this.wake(name);
  }

  /**
   * Prompts an attached, idle session to collect its messages, unless all of them are quiet. A busy one picks them
   * up through its hooks. Returns whether the session was to be woken.
   */
  private wake(name: string): boolean {
    if (!this.hasLoudMessages(name) || this.now() < (this.busyUntil.get(name) ?? 0)) return false;
    this.attachments.get(name)?.send({ type: "wake", pending: this.store.pendingCount(name).all });
    return true;
  }

  /** Lets an adapter record waiting quiet messages. This prompts nothing, so it does not matter if the session is busy. */
  private notice(name: string): void {
    const { all, quiet } = this.store.pendingCount(name);
    if (quiet) this.attachments.get(name)?.send({ type: "notice", pending: all });
  }

  /** Whether any waiting message is worth waking the session or keeping it running for. */
  private hasLoudMessages(name: string): boolean {
    const { all, quiet } = this.store.pendingCount(name);
    return all > quiet;
  }

  private resolve(caller: Caller): Agent {
    if (caller.managed) {
      const agent =
        caller.harness && caller.session ? this.store.agentBySession(caller.harness, caller.session) : undefined;
      if (!agent?.open) {
        throw new ApiError(
          "unregistered_session",
          "This session has no agent-message address, so it cannot send or receive messages. Ask the session that started it, or the user, to pass the message on.",
        );
      }
      if (caller.as && caller.as !== agent.name) {
        throw new ApiError(
          "identity_locked",
          `This session is registered as "${agent.name}" and cannot act as "${caller.as}".`,
        );
      }
      return agent;
    }
    if (caller.as) {
      if (!isName(caller.as)) throw new ApiError("invalid_name", `Invalid agent name: ${caller.as}`);
      return (
        this.store.agent(caller.as) ??
        this.register({ harness: "cli", session: caller.as, cwd: caller.cwd ?? "", name: caller.as })
      );
    }
    if (caller.harness && caller.session) {
      // The caller's directory may differ from the session's, so an agent that is already known is left as it is.
      const agent = this.store.agentBySession(caller.harness, caller.session);
      if (agent?.open) return agent;
      const { harness, session } = caller;
      const cwd = agent?.cwd ?? caller.cwd ?? "";
      if (!this.ended.has(sessionKey(harness, session))) return this.register({ harness, session, cwd });
      // A command that outlived its session may still send in its name, which does not bring the session back.
      return (
        agent ?? {
          name: this.pickName(harness, session, cwd),
          harness,
          session,
          cwd,
          open: false,
          seenAt: this.now(),
        }
      );
    }
    throw new ApiError(
      "unknown_caller",
      "Cannot tell which agent is calling. Run this inside an agent session, or pass --as <name>.",
    );
  }

  private state({ name }: { name: string }): AgentState {
    if (this.attachments.has(name)) return "live";
    return this.now() < (this.busyUntil.get(name) ?? 0) ? "working" : "idle";
  }

  /** Refuses a message to an idle recipient, naming sessions that are awake where the recipient works. */
  private refuseIdle({ from, to }: Message, recipient: Pick<AgentInfo, "harness" | "cwd">): never {
    const { device } = parseAddress(to);
    const others = this.peers()
      .peers.filter((peer) => peer.device === device && peer.cwd === recipient.cwd)
      .filter((peer) => peer.state !== "idle" && peer.address !== from)
      .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0))
      .slice(0, SUGGESTIONS)
      .map((peer) => `\n  ${peer.address} (${peer.harness}, ${peer.state})`);
    throw new ApiError(
      "recipient_idle",
      `Not sent: "${to}" (${recipient.harness}) is idle, so it would read the message only when its user next turns to it. ` +
        "To leave the message for then, send it again with --idle." +
        (others.length
          ? ` If you meant another session, these are awake in the same directory:${others.join("")}`
          : ""),
    );
  }

  /** The agent of the session that this harness process ran until now. */
  private agentOfProcess(harness: string, process: ProcessRef): Agent | undefined {
    return this.store.agents().find((agent) => {
      if (agent.harness !== harness) return false;
      if (this.attachments.get(agent.name)?.pid === process.pid) return true;
      return agent.open && agent.process !== undefined && isSame(agent.process, process);
    });
  }

  /** The agent whose session runs in this process, if the process is known and still the same one. */
  private agentOfPid(harness: string, pid: number): Agent | undefined {
    const agent = this.store
      .agents()
      .find((candidate) => candidate.harness === harness && candidate.open && candidate.process?.pid === pid);
    return agent && isRunning(agent.process!, this.processes()) ? agent : undefined;
  }

  /**
   * Whether the session counts as existing: attached, or not ended. If nothing would tell the node that it ended,
   * because its process is not known, it is given up after a while.
   */
  private isOpen(agent: Agent): boolean {
    if (this.attachments.has(agent.name)) return true;
    return agent.open && (agent.process !== undefined || agent.seenAt > this.now() - LISTED_MS);
  }

  /** Closes an agent. It stays known if it has messages, so that the session finds them when it is resumed. */
  private finish(name: string): void {
    this.activeAt.delete(name);
    this.busyUntil.delete(name);
    const agent = this.store.agent(name);
    if (agent && !this.store.deleteAgentIfUnused(name)) this.store.saveAgent({ ...agent, open: false });
  }

  private pickName(harness: string, session: string, cwd: string, requested?: string): string {
    if (requested !== undefined) {
      if (!isName(requested)) throw new ApiError("invalid_name", `Invalid agent name: ${requested}`);
      if (this.store.agent(requested)) this.reap();
      const holder = this.store.agent(requested);
      // A name used with `--as` in a terminal is no session, and gives way to one.
      if (holder && holder.harness !== "cli" && this.isOpen(holder))
        throw new ApiError("name_taken", `The name "${requested}" belongs to another open session`);
      return requested;
    }
    // Derived from the session, so that a session whose agent was forgotten gets the same name when it is resumed.
    const base = (toName(basename(cwd)) || harness).slice(0, 40);
    for (let attempt = 0; ; attempt++) {
      const hash = createHash("sha256")
        .update(JSON.stringify([harness, session, attempt]))
        .digest();
      const word = (offset: number) => WORDS[hash.readUInt32BE(offset) % WORDS.length];
      const name = `${base}-${word(0)}-${word(4)}`;
      if (!this.store.agent(name)) return name;
    }
  }

  private agentInfos(): AgentInfo[] {
    return this.store
      .agents()
      .filter((agent) => this.isOpen(agent))
      .map(({ name, harness, cwd, seenAt }) => ({
        name,
        harness,
        cwd,
        online: this.attachments.has(name),
        activeAt: Math.max(seenAt, this.activeAt.get(name) ?? 0),
      }));
  }
}

const sessionKey = (harness: string, session: string): string => JSON.stringify([harness, session]);

function address(text: string) {
  try {
    return parseAddress(text);
  } catch {
    throw new ApiError("invalid_address", `Invalid address "${text}". Use <agent> or <agent>@<device>.`);
  }
}

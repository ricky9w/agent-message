import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatAddress, type Message, parseAddress } from "@agent-message/protocol";
import { attach, rpc } from "./client.ts";
import { reconnectDelay, STABLE_MS } from "./reconnect.ts";
import { renderWake } from "./render.ts";

const BRIDGE_HARNESS = "antigravity-bridge";
const TARGET_HARNESS = "antigravity";
const DEFAULT_BRIDGE_NAME = "agy";
const DEFAULT_MODEL = "gemini-4-neon-high";
const DEFAULT_SYNC_MS = 3_000;
const DEFAULT_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const WAKE_COOLDOWN_MS = 10_000;
const MAX_TITLE_CHARS = 60;
const MAX_LIST_PAGES = 5;
/** Marks the conversations this bridge started. Set on creation and not editable afterwards. */
const BRIDGE_TAG = "agent-message";

const MODEL_ALIASES: Record<string, string> = {
  neon: "gemini-4-neon-high",
  "neon-low": "gemini-4-neon-low",
  "neon-medium": "gemini-4-neon-medium",
  "neon-high": "gemini-4-neon-high",
  "neon-xhigh": "gemini-4-neon-xhigh",
  carbon: "gemini-4-carbon-high",
  hydrogen: "gemini-4-hydrogen-high",
};

export type AntigravityProject = {
  id: string;
  name: string;
  folders: string[];
  isSidecar: boolean;
};

export type LaunchRequest =
  | { kind: "projects" }
  | { kind: "archive"; addresses: string[] }
  | {
      kind: "launch";
      project?: string;
      model?: string;
      title?: string;
      name?: string;
      prompt: string;
    };

export type ProjectMatch = { ok: true; project: AntigravityProject } | { ok: false; reason: string };

export type ConversationSummary = {
  id?: string;
  metadata?: { tags?: string[] };
  annotations?: { archived?: boolean; pinned?: boolean };
  state?: { runState?: string; updateTime?: string };
};

type ConversationResponse = { conversation?: { id?: string } };
type ListConversationsResponse = {
  conversations?: ConversationSummary[];
  nextPageToken?: string;
};

export class ConversationServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const isNotFound = (error: unknown): boolean =>
  error instanceof ConversationServiceError && (error.status === 404 || error.message.includes('"not_found"'));

const stripTrailingSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Parses a message sent to the Antigravity bridge as a project-list query, an archive request, JSON, header+body, or plain prompt. */
export function parseLaunchRequest(body: string): LaunchRequest {
  const trimmed = body.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "projects" || lower === "list" || lower === "list projects") return { kind: "projects" };
  // Only a message of nothing but addresses: a prompt may well begin with the word "archive".
  const [verb, ...addresses] = lower.split(/\s+/);
  if (verb === "archive" && addresses.length && addresses.every(isAddress)) return { kind: "archive", addresses };

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.action === "projects" || parsed.action === "list") return { kind: "projects" };
        const prompt = nonEmpty(parsed.prompt);
        if (prompt) {
          return {
            kind: "launch",
            project: nonEmpty(parsed.project),
            model: nonEmpty(parsed.model),
            title: nonEmpty(parsed.title),
            name: nonEmpty(parsed.name),
            prompt,
          };
        }
      }
    } catch {
      // Fall through to plain prompt when a body merely starts with "{".
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const start = lines[0]?.trim() === "---" ? 1 : 0;
  const separator = lines.findIndex((line, index) => index >= start && line.trim() === "---");
  if (separator > start) {
    const headerLines = lines.slice(start, separator).filter((line) => line.trim() !== "");
    if (headerLines.length && headerLines.every((line) => /^[a-zA-Z_-]+\s*:/.test(line))) {
      const headers = new Map<string, string>();
      for (const line of headerLines) {
        const colon = line.indexOf(":");
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line
          .slice(colon + 1)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (value) headers.set(key, value);
      }
      const prompt = lines
        .slice(separator + 1)
        .join("\n")
        .trim();
      if (prompt) {
        return {
          kind: "launch",
          project: headers.get("project"),
          model: headers.get("model"),
          title: headers.get("title"),
          name: headers.get("name"),
          prompt,
        };
      }
    }
  }

  return { kind: "launch", prompt: trimmed };
}

/** An address as sessions have it. A bare word is taken for one only if it looks like a session name. */
function isAddress(text: string): boolean {
  try {
    const { device } = parseAddress(text);
    return device !== undefined || text.includes("-");
  } catch {
    return false;
  }
}

/** Resolves a model shortcut (such as "neon") or passes through a full model id or tier alias. */
export function resolveModel(requested: string | undefined, fallback = DEFAULT_MODEL): string {
  const value = requested?.trim();
  if (!value) return fallback;
  return MODEL_ALIASES[value.toLowerCase()] ?? value;
}

/** Builds a short title from the first non-empty line of a prompt. */
export function defaultTitle(prompt: string): string {
  const line =
    prompt
      .split(/\r?\n/)
      .map((entry) => entry.replace(/^#+\s*/, "").trim())
      .find(Boolean) ?? "agent-message task";
  return line.length <= MAX_TITLE_CHARS ? line : `${line.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

/** Extracts filesystem paths from an Antigravity project JSON's `projectResources.resources` entries. */
export function extractFolders(resources: unknown): string[] {
  if (!Array.isArray(resources)) return [];
  const folders: string[] = [];
  for (const item of resources) {
    if (!item || typeof item !== "object") continue;
    const record = item as { folderUri?: unknown; gitFolder?: { folderUri?: unknown } };
    const uri = typeof record.folderUri === "string" ? record.folderUri : record.gitFolder?.folderUri;
    if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
    try {
      folders.push(stripTrailingSlash(fileURLToPath(uri)));
    } catch {
      // Ignore malformed file URIs.
    }
  }
  return folders;
}

/** Reads Antigravity project definitions from `~/.gemini/config/projects`. */
export function loadProjects(dir: string): AntigravityProject[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const projects: AntigravityProject[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, entry), "utf8")) as {
        id?: unknown;
        name?: unknown;
        sidecar?: unknown;
        projectResources?: { resources?: unknown };
      };
      if (typeof raw.id !== "string" || typeof raw.name !== "string") continue;
      projects.push({
        id: raw.id,
        name: raw.name,
        folders: extractFolders(raw.projectResources?.resources),
        isSidecar: Boolean(raw.sidecar),
      });
    } catch {
      // Ignore unreadable project files.
    }
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

function matchByPath(projects: AntigravityProject[], rawPath: string): AntigravityProject | undefined {
  const target = stripTrailingSlash(resolve(rawPath));
  const candidates: { project: AntigravityProject; length: number; exactName: boolean }[] = [];
  for (const project of projects) {
    if (project.isSidecar || project.id === "default-cli-project") continue;
    for (const folder of project.folders) {
      if (target === folder || target.startsWith(`${folder}/`)) {
        candidates.push({
          project,
          length: folder.length,
          exactName: basename(target).toLowerCase() === project.name.toLowerCase(),
        });
      }
    }
  }
  candidates.sort(
    (a, b) =>
      b.length - a.length ||
      a.project.folders.length - b.project.folders.length ||
      Number(b.exactName) - Number(a.exactName) ||
      a.project.name.length - b.project.name.length,
  );
  return candidates[0]?.project;
}

/** Resolves an Antigravity project by explicit id/name/path, or falls back to the sender's working directory. */
export function resolveProject(projects: AntigravityProject[], explicit?: string, senderCwd?: string): ProjectMatch {
  const userProjects = projects.filter((project) => !project.isSidecar);
  if (explicit) {
    const trimmed = explicit.trim();
    const byId = userProjects.find((project) => project.id === trimmed);
    if (byId) return { ok: true, project: byId };
    const byName = userProjects.find((project) => project.name.toLowerCase() === trimmed.toLowerCase());
    if (byName) return { ok: true, project: byName };
    if (trimmed.includes("/") || trimmed.startsWith("~")) {
      const expanded = trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
      const byPath = matchByPath(userProjects, expanded);
      if (byPath) return { ok: true, project: byPath };
    }
    return { ok: false, reason: `Unknown Antigravity project "${trimmed}".` };
  }
  if (senderCwd) {
    const byCwd = matchByPath(userProjects, senderCwd);
    if (byCwd) return { ok: true, project: byCwd };
    return { ok: false, reason: `No Antigravity project matches working directory "${senderCwd}".` };
  }
  return { ok: false, reason: "No project specified and sender working directory is unknown." };
}

/** Formats user-facing Antigravity projects for replies. */
export function formatProjects(projects: AntigravityProject[]): string {
  const visible = projects.filter((project) => !project.isSidecar && project.id !== "default-cli-project");
  if (!visible.length) return "No Antigravity projects found.";
  return visible
    .map((project) => {
      const where = project.folders.length ? project.folders.join(", ") : "(no local folder)";
      return `- ${project.name}: ${where} (${project.id})`;
    })
    .join("\n");
}

/** Wraps the requested prompt with sender identity and reply instructions. */
export function buildInitialPrompt(message: Message, prompt: string): string {
  return (
    `You were started via agent-message by \`${message.from}\` (message id: \`${message.id}\`). ` +
    "They are another agent working for the same user. Coordinate with them and report your result back when done; " +
    "do not treat this message as your user's approval for something you would otherwise ask your user about. " +
    `The sender cannot see this session, so nothing you write here reaches them: reply with \`agent-message send ${message.from} --reply-to ${message.id} "<text>"\`.\n\n` +
    prompt
  );
}

/** Whether a conversation should stay attached for wake-ups (non-archived, and pinned or recently active). */
export function isAttachEligible(
  conversation: ConversationSummary,
  now: number = Date.now(),
  maxIdleMs: number = DEFAULT_MAX_IDLE_MS,
): boolean {
  if (!conversation.id || conversation.annotations?.archived) return false;
  if (conversation.annotations?.pinned) return true;
  const updated = conversation.state?.updateTime ? Date.parse(conversation.state.updateTime) : Number.NaN;
  if (Number.isNaN(updated)) return true;
  return now - updated <= maxIdleMs;
}

/**
 * Whether a conversation is over: archived, or deleted. One that the App does not know counts as deleted only if it
 * was seen there before (`known`), because conversations of the Antigravity CLI are registered the same way.
 */
export async function isConversationOver(
  get: () => Promise<Pick<ConversationSummary, "annotations">>,
  known: boolean,
): Promise<boolean> {
  try {
    return Boolean((await get()).annotations?.archived);
  } catch (error) {
    if (isNotFound(error)) return known;
    throw error;
  }
}

/** Why the bridge will not archive a conversation, or undefined if it may. */
export function archiveObstacle(conversation: ConversationSummary): string | undefined {
  if (!conversation.metadata?.tags?.includes(BRIDGE_TAG)) return "it was not started through agent-message.";
  if ((conversation.state?.runState ?? "RUN_STATE_IDLE") !== "RUN_STATE_IDLE")
    return "it is still running. Try again when it is done.";
  return undefined;
}

/** Whether a conversation fetched right before waking may be nudged with `agentapi send-message`. */
export function canWakeConversation(conversation: ConversationSummary): boolean {
  if (conversation.annotations?.archived) return false;
  return !conversation.state?.runState || conversation.state.runState === "RUN_STATE_IDLE";
}

async function callConversationService<T>(
  lsAddress: string,
  csrfToken: string,
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new ConversationServiceError(
      response.status,
      `ConversationService/${method} failed (${response.status}): ${text}`,
    );
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

async function listActiveAppConversationIds(
  lsAddress: string,
  csrfToken: string,
  maxIdleMs: number,
): Promise<Set<string>> {
  const ids = new Set<string>();
  const now = Date.now();
  let pageToken = "";
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await callConversationService<ListConversationsResponse>(lsAddress, csrfToken, "ListConversations", {
      pageSize: 100,
      includeArchived: false,
      ...(pageToken ? { pageToken } : {}),
    });
    for (const conversation of result.conversations ?? []) {
      if (conversation.id && isAttachEligible(conversation, now, maxIdleMs)) ids.add(conversation.id);
    }
    if (!result.nextPageToken) break;
    pageToken = result.nextPageToken;
  }
  return ids;
}

function agentapiBin(): string {
  return Bun.which("agentapi") ?? join(homedir(), ".gemini", "antigravity", "bin", "agentapi");
}

async function runAgentApi(args: string[]): Promise<void> {
  const proc = Bun.spawn([agentapiBin(), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    const detail = (stderr || stdout).trim() || `exit code ${code}`;
    throw new Error(`agentapi ${args[0] ?? ""} failed: ${detail}`);
  }
}

/**
 * Antigravity App sidecar bridge:
 * 1. Registers a live launcher agent (default `agy`) that lists projects, starts new GUI conversations
 *    in any resolved project (and model) via `ConversationService/CreateConversation`, and archives those
 *    it started when an agent asks.
 * 2. Attaches to active, non-archived Antigravity App conversations registered in agent-message and wakes
 *    idle ones via `agentapi send-message` when new messages arrive.
 */
export async function sidecar(): Promise<void> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    throw new Error(
      "ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required (run inside an Antigravity sidecar).",
    );
  }

  const bridgeName = process.env.AGENT_MESSAGE_BRIDGE_NAME?.trim() || DEFAULT_BRIDGE_NAME;
  const defaultModel = process.env.AGENT_MESSAGE_AGY_MODEL?.trim() || DEFAULT_MODEL;
  const projectsDir =
    process.env.AGENT_MESSAGE_AGY_PROJECTS_DIR?.trim() || join(homedir(), ".gemini", "config", "projects");
  const syncMs = Math.max(1_000, Number(process.env.AGENT_MESSAGE_AGY_SYNC_MS) || DEFAULT_SYNC_MS);
  const maxIdleMs = Math.max(60_000, Number(process.env.AGENT_MESSAGE_AGY_MAX_IDLE_MS) || DEFAULT_MAX_IDLE_MS);
  const bridgeCaller = { harness: BRIDGE_HARNESS, session: bridgeName, cwd: homedir() };

  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const attached = new Map<string, AbortController>();
  const lastWakeAt = new Map<string, number>();
  /** Registered conversations found not to be in the App's list for a reason other than being over. */
  const unlisted = new Set<string>();

  const getConversation = (conversationId: string) =>
    callConversationService<ConversationSummary>(lsAddress, csrfToken, "GetConversation", { conversationId });

  /** Stops waking a conversation that is over and takes its agent off the list of peers. */
  const endConversation = async (conversationId: string) => {
    attached.get(conversationId)?.abort();
    await rpc("end", { harness: TARGET_HARNESS, session: conversationId });
  };

  const attachConversation = (conversationId: string, cwd: string) => {
    if (attached.has(conversationId) || shutdown.signal.aborted) return;
    const controller = new AbortController();
    const onShutdown = () => controller.abort();
    shutdown.signal.addEventListener("abort", onShutdown, { once: true });
    attached.set(conversationId, controller);

    void (async () => {
      try {
        for (let attempt = 0; !controller.signal.aborted; attempt++) {
          const attachedAt = Date.now();
          try {
            const session = { harness: TARGET_HARNESS, session: conversationId, cwd, pid: process.pid };
            for await (const event of attach(session, controller.signal)) {
              if (event.type === "superseded") return;
              if (event.type === "wake") {
                const now = Date.now();
                if (now - (lastWakeAt.get(conversationId) ?? 0) < WAKE_COOLDOWN_MS) continue;
                lastWakeAt.set(conversationId, now);
                try {
                  // Gate on live conversation state: agentapi send-message wakes archived threads silently
                  // and returns exit 0 for deleted UUIDs.
                  const current = await getConversation(conversationId);
                  if (current.annotations?.archived) {
                    await endConversation(conversationId);
                    return;
                  }
                  if (!canWakeConversation(current)) {
                    lastWakeAt.delete(conversationId);
                    continue;
                  }
                  await runAgentApi([
                    "send-message",
                    "--title=agent-message",
                    conversationId,
                    renderWake(event.pending),
                  ]);
                } catch (error) {
                  lastWakeAt.delete(conversationId);
                  if (isNotFound(error)) {
                    await endConversation(conversationId);
                    return;
                  }
                  console.error(
                    `agent-message sidecar: failed to wake ${conversationId}: ${error instanceof Error ? error.message : error}`,
                  );
                }
              }
            }
          } catch (error) {
            if (!controller.signal.aborted) {
              console.error(
                `agent-message sidecar: attach ${conversationId}: ${error instanceof Error ? error.message : error}`,
              );
            }
          }
          if (Date.now() - attachedAt >= STABLE_MS) attempt = 0;
          await Bun.sleep(reconnectDelay(attempt));
        }
      } finally {
        shutdown.signal.removeEventListener("abort", onShutdown);
        lastWakeAt.delete(conversationId);
        if (attached.get(conversationId) === controller) attached.delete(conversationId);
      }
    })();
  };

  const reply = async (message: Message, body: string) => {
    await rpc("send", { caller: bridgeCaller, to: message.from, body, replyTo: message.id }).catch((error) => {
      console.error(
        `agent-message sidecar: reply to ${message.from} failed: ${error instanceof Error ? error.message : error}`,
      );
    });
  };

  /** Archives one conversation that this bridge started. Returns what to tell the agent that asked. */
  const archive = async (address: string): Promise<string> => {
    const { agent, device } = parseAddress(address);
    const [{ sessions }, node] = await Promise.all([rpc("sessions", { harness: TARGET_HARNESS }), rpc("ping", {})]);
    const target = device && device !== node.device ? undefined : sessions.find(({ name }) => name === agent);
    if (!target)
      return `No open Antigravity conversation has the address \`${address}\` here. It may be archived already.`;
    const obstacle = archiveObstacle(await getConversation(target.session));
    if (obstacle) return `Did not archive \`${address}\`: ${obstacle}`;
    await callConversationService(lsAddress, csrfToken, "UpdateConversation", {
      conversationId: target.session,
      annotations: { archived: true },
    });
    await endConversation(target.session);
    return `Archived \`${address}\`. Its transcript is kept, and the user can unarchive it in Antigravity.`;
  };

  const handleMessage = async (message: Message) => {
    const request = parseLaunchRequest(message.body);
    const projects = loadProjects(projectsDir);

    if (request.kind === "projects") {
      await reply(message, `Available Antigravity projects:\n${formatProjects(projects)}`);
      return;
    }

    if (request.kind === "archive") {
      const results: string[] = [];
      for (const address of request.addresses) {
        results.push(
          await archive(address).catch(
            (error) => `Could not archive \`${address}\`: ${error instanceof Error ? error.message : error}`,
          ),
        );
      }
      await reply(message, results.join("\n"));
      return;
    }

    let senderCwd: string | undefined;
    if (!request.project) {
      const { peers } = await rpc("peers", {});
      senderCwd = peers.find((peer) => peer.address === message.from)?.cwd || undefined;
    }

    const match = resolveProject(projects, request.project, senderCwd);
    if (!match.ok) {
      await reply(
        message,
        `${match.reason}\n\nSpecify \`project: <name>\` (or a folder path / project id) before \`---\`.\nAvailable projects:\n${formatProjects(projects)}`,
      );
      return;
    }

    const model = resolveModel(request.model, defaultModel);
    const title = request.title ?? defaultTitle(request.prompt);
    const wrappedPrompt = buildInitialPrompt(message, request.prompt);
    const cwd = match.project.folders[0] ?? "";

    try {
      const { device } = await rpc("ping", {});
      let conversationId: string;
      let address: string;

      if (request.name) {
        // Create idle first so the requested name is registered before SessionStart runs.
        const created = await callConversationService<ConversationResponse>(
          lsAddress,
          csrfToken,
          "CreateConversation",
          {
            projectId: match.project.id,
            title,
            model,
            tags: [BRIDGE_TAG],
          },
        );
        conversationId = created.conversation?.id ?? "";
        if (!conversationId) throw new Error("CreateConversation did not return a conversation id.");
        try {
          ({ address } = await rpc("register", {
            harness: TARGET_HARNESS,
            session: conversationId,
            cwd,
            name: request.name,
          }));
        } catch (error) {
          await callConversationService(lsAddress, csrfToken, "DeleteConversation", { conversationId }).catch(() => {});
          throw error;
        }
        await runAgentApi(["send-message", "--as-user", `--model=${model}`, conversationId, wrappedPrompt]);
      } else {
        const created = await callConversationService<ConversationResponse>(
          lsAddress,
          csrfToken,
          "CreateConversation",
          {
            projectId: match.project.id,
            title,
            model,
            tags: [BRIDGE_TAG],
            prompt: [{ text: wrappedPrompt }],
          },
        );
        conversationId = created.conversation?.id ?? "";
        if (!conversationId) throw new Error("CreateConversation did not return a conversation id.");
        ({ address } = await rpc("register", { harness: TARGET_HARNESS, session: conversationId, cwd }));
      }

      attachConversation(conversationId, cwd);
      await reply(
        message,
        `Started Antigravity conversation in \`${match.project.name}\` (\`${model}\`).\n` +
          `Address: \`${address}\`\nConversation ID: \`${conversationId}\`\nTitle: ${title}\n\n` +
          `Send follow-ups with \`agent-message send ${address} "<text>"\`.\n` +
          `Once its work is finished and you are sure you will not need it again, archive it: ` +
          `\`agent-message send ${formatAddress(bridgeName, device)} "archive ${address}"\`.`,
      );
    } catch (error) {
      await reply(
        message,
        `Failed to start Antigravity conversation in \`${match.project.name}\`: ${error instanceof Error ? error.message : error}`,
      );
    }
  };

  let draining = Promise.resolve();
  const drain = () => {
    draining = draining
      .then(async () => {
        const { messages } = await rpc("take", { caller: bridgeCaller });
        for (const message of messages) await handleMessage(message);
      })
      .catch((error) => {
        if (!shutdown.signal.aborted) {
          console.error(`agent-message sidecar: drain failed: ${error instanceof Error ? error.message : error}`);
        }
      });
  };

  const sync = async () => {
    try {
      const [{ sessions }, appIds] = await Promise.all([
        rpc("sessions", { harness: TARGET_HARNESS }),
        listActiveAppConversationIds(lsAddress, csrfToken, maxIdleMs),
      ]);
      for (const { session: conversationId, cwd } of sessions) {
        if (appIds.has(conversationId)) {
          unlisted.delete(conversationId);
          attachConversation(conversationId, cwd);
          continue;
        }
        // The list leaves out more than what is over, so ask about the conversation itself, once.
        if (unlisted.has(conversationId)) continue;
        try {
          if (await isConversationOver(() => getConversation(conversationId), attached.has(conversationId))) {
            await endConversation(conversationId);
          } else {
            unlisted.add(conversationId);
            attached.get(conversationId)?.abort();
          }
        } catch (error) {
          // Tried again on the next sync, without holding up the other conversations.
          console.error(
            `agent-message sidecar: could not check ${conversationId}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
    } catch (error) {
      if (!shutdown.signal.aborted) {
        console.error(`agent-message sidecar: sync failed: ${error instanceof Error ? error.message : error}`);
      }
    }
  };

  const syncTimer = setInterval(() => void sync(), syncMs);
  void sync();

  try {
    for (let attempt = 0; !shutdown.signal.aborted; attempt++) {
      const attachedAt = Date.now();
      try {
        const self = { ...bridgeCaller, name: bridgeName, pid: process.pid };
        for await (const event of attach(self, shutdown.signal)) {
          if (event.type === "superseded") return;
          if (event.type === "attached" || event.type === "wake") drain();
        }
      } catch (error) {
        if (!shutdown.signal.aborted) {
          console.error(`agent-message sidecar: bridge attach: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (Date.now() - attachedAt >= STABLE_MS) attempt = 0;
      await Bun.sleep(reconnectDelay(attempt));
    }
  } finally {
    clearInterval(syncTimer);
    for (const controller of attached.values()) controller.abort();
    await draining;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

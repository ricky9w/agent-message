import type { Message } from "@agent-message/protocol";
import { ApiError, type HarnessProcess } from "./api.ts";
import { rpc } from "./client.ts";
import { owningProcess } from "./processes.ts";
import { renderInbox, renderIntro } from "./render.ts";

/** The fields of a hook's input that both Claude Code and Codex provide. */
type HookInput = {
  hook_event_name: string;
  session_id: string;
  cwd: string;
  /** Set when the hook fires inside a subagent, whose context is not the session's. */
  agent_id?: string;
};

/** The fields of a native Antigravity hook's input (camelCase protojson). */
type AntigravityHookInput = {
  hookEventName: string;
  conversationId: string;
  cwd?: string;
  workspacePaths?: string[];
  /** Top-level conversation id; differs from conversationId inside subagents (App 2.38+, CLI 1.5.22+). */
  rootConversationId?: string;
  terminationReason?: string;
};

/** What handling a hook depends on, replaceable in tests. */
export type HookDeps = {
  call: typeof rpc;
  /** The harness process this hook belongs to. */
  owner: (harness: string) => HarnessProcess | undefined;
  env: NodeJS.ProcessEnv;
};

const context = (event: string, text: string) => ({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

/** Antigravity native hook output is strictly parsed as protojson. */
const systemMessage = (text: string) => ({
  injectSteps: [{ systemMessage: { systemMessage: text } }],
});

/** Registers a starting session and returns what to tell it: its address, and any messages that are waiting. */
async function start(
  session: { harness: string; session: string; cwd: string },
  { call, owner, env }: HookDeps,
): Promise<string> {
  const name = env.AGENT_MESSAGE_NAME;
  const register = (wanted?: string) => call("register", { ...session, name: wanted, process: owner(session.harness) });
  try {
    let note = "";
    const { address, messages } = await register(name).catch((error) => {
      // Processes a session starts inherit its environment, and with it the name that the session itself holds.
      if (!(error instanceof ApiError && error.code === "name_taken")) throw error;
      note = ` The name "${name}" was not available: another open session holds it.`;
      return register();
    });
    return [renderIntro(address) + note, ...(messages.length ? [renderInbox(messages)] : [])].join("\n\n");
  } catch (error) {
    return `agent-message is unavailable in this session: ${error instanceof Error ? error.message : error}`;
  }
}

/** Handles one Antigravity native hook payload and returns the JSON object to print (or `{}` for no-op). */
async function handleAntigravity(input: AntigravityHookInput, deps: HookDeps): Promise<unknown> {
  const { call, owner } = deps;
  if (input.rootConversationId && input.rootConversationId !== input.conversationId) return {};
  const event = input.hookEventName;
  const cwd = input.cwd || input.workspacePaths?.[0] || "";
  const session = { harness: "antigravity", session: input.conversationId, cwd };

  if (event === "SessionStart") return systemMessage(await start(session, deps));

  if (event === "Stop") {
    // Only take mail and continue on a normal completion; leave mail unread when the turn was canceled or errored.
    if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return {};
    const messages = await call("take", { caller: session, turn: "ending" }, { start: false }).then(
      (result) => result.messages,
      (): Message[] => [],
    );
    return messages.length ? { decision: "continue", reason: renderInbox(messages) } : {};
  }

  if (event === "PreInvocation" || event === "PostInvocation") {
    const messages = await call("take", { caller: session, turn: "active" }, { start: false })
      .catch((error) => {
        // An archived conversation that is continued starts no new session, but a model invocation shows that it goes on.
        if (!(error instanceof ApiError && error.code === "session_ended")) throw error;
        return call("register", { ...session, process: owner("antigravity") }, { start: false });
      })
      .then(
        (result) => result.messages,
        (): Message[] => [],
      );
    return messages.length ? systemMessage(renderInbox(messages)) : {};
  }

  return {};
}

/** Pure dispatcher for a decoded hook payload. */
export async function handleHook(harness: string, raw: unknown, overrides: Partial<HookDeps> = {}): Promise<unknown> {
  const deps: HookDeps = {
    call: rpc,
    owner: (name) => owningProcess(name, process.ppid),
    env: process.env,
    ...overrides,
  };
  const { call, env } = deps;
  const outer = env.AGENT_MESSAGE_HARNESS;
  if (outer && outer !== harness) return harness === "antigravity" ? {} : undefined;

  if (harness === "antigravity") return handleAntigravity(raw as AntigravityHookInput, deps);

  const input = raw as HookInput;
  const event = input.hook_event_name;
  const session = { harness, session: input.session_id, cwd: input.cwd };

  if (event === "SessionStart") return context(event, await start(session, deps));
  if (event === "SessionEnd") {
    await call("end", session, { start: false }).catch(() => {});
    return undefined;
  }
  if (!input.agent_id) {
    // Between turns and tool calls a missing node just means there is nothing to deliver; never start one here.
    const turn = event === "Stop" ? "ending" : "active";
    const messages = await call("take", { caller: session, turn }, { start: false }).then(
      (result) => result.messages,
      (): Message[] => [],
    );
    if (messages.length) {
      // A session about to go idle is kept going so that it reads what arrived.
      return event === "Stop"
        ? { decision: "block", reason: renderInbox(messages) }
        : context(event, renderInbox(messages));
    }
  }
  return undefined;
}

/**
 * Handles one hook invocation from a harness: reads the event on stdin and prints the hook's JSON result.
 * Session start registers the session; later events hand over whatever arrived in the meantime.
 */
export async function hook(harness: string): Promise<void> {
  const output = await handleHook(harness, await Bun.stdin.json());
  if (output !== undefined) console.log(JSON.stringify(output));
}

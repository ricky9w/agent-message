import type { Message } from "@agent-message/protocol";
import { rpc } from "./client.ts";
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

type RpcFn = typeof rpc;

const context = (event: string, text: string) => ({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

/** Antigravity native hook output is strictly parsed as protojson. */
const systemMessage = (text: string) => ({
  injectSteps: [{ systemMessage: { systemMessage: text } }],
});

/** Process ids of this process's ancestors, nearest first. */
function ancestors(): number[] {
  const { stdout } = Bun.spawnSync(["ps", "-axo", "pid=,ppid="]);
  const parents = new Map(
    stdout
      .toString()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]),
  );
  const chain: number[] = [];
  for (let pid = process.ppid; pid > 1 && chain.length < 16; pid = parents.get(pid) ?? 0) chain.push(pid);
  return chain;
}

/** Handles one Antigravity native hook payload and returns the JSON object to print (or `{}` for no-op). */
async function handleAntigravity(
  input: AntigravityHookInput,
  call: RpcFn,
  pids: () => number[],
  env: NodeJS.ProcessEnv,
): Promise<unknown> {
  if (input.rootConversationId && input.rootConversationId !== input.conversationId) return {};
  const event = input.hookEventName;
  const cwd = input.cwd || input.workspacePaths?.[0] || "";
  const session = { harness: "antigravity", session: input.conversationId, cwd };

  if (event === "SessionStart") {
    try {
      const { address, messages } = await call("register", {
        ...session,
        name: env.AGENT_MESSAGE_NAME,
        ancestors: pids(),
      });
      return systemMessage([renderIntro(address), ...(messages.length ? [renderInbox(messages)] : [])].join("\n\n"));
    } catch (error) {
      return systemMessage(
        `agent-message is unavailable in this session: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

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
    const messages = await call("take", { caller: session, turn: "active" }, { start: false }).then(
      (result) => result.messages,
      (): Message[] => [],
    );
    return messages.length ? systemMessage(renderInbox(messages)) : {};
  }

  return {};
}

/** Pure dispatcher for a decoded hook payload, with `call`, `pids`, and `env` injectable for tests. */
export async function handleHook(
  harness: string,
  raw: unknown,
  call: RpcFn = rpc,
  pids: () => number[] = ancestors,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  const outer = env.AGENT_MESSAGE_HARNESS;
  if (outer && outer !== harness) return harness === "antigravity" ? {} : undefined;

  if (harness === "antigravity") return handleAntigravity(raw as AntigravityHookInput, call, pids, env);

  const input = raw as HookInput;
  const event = input.hook_event_name;
  const session = { harness, session: input.session_id, cwd: input.cwd };

  if (event === "SessionStart") {
    try {
      const { address, messages } = await call("register", {
        ...session,
        name: env.AGENT_MESSAGE_NAME,
        ancestors: pids(),
      });
      return context(event, [renderIntro(address), ...(messages.length ? [renderInbox(messages)] : [])].join("\n\n"));
    } catch (error) {
      return context(
        event,
        `agent-message is unavailable in this session: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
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

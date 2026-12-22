import { expect, test } from "bun:test";
import type { Message } from "@agent-message/protocol";
import type { rpc } from "../src/client.ts";
import { handleHook } from "../src/hook.ts";

const sample: Message = {
  id: "m1",
  from: "peer@mac",
  to: "app-1234@mac",
  body: "hello",
  sentAt: 1_700_000_000_000,
};

type Call = { op: string; params: unknown; options: unknown };

function stub(handler: (op: string, params: unknown) => unknown) {
  const calls: Call[] = [];
  const fn = (async (op: string, params: unknown, options?: unknown) => {
    calls.push({ op, params, options });
    return handler(op, params);
  }) as unknown as typeof rpc;
  return { fn, calls };
}

test("codex/claude hook uses hookSpecificOutput and block on Stop", async () => {
  const { fn, calls } = stub((op) =>
    op === "register" ? { address: "app-1234@mac", messages: [] } : { messages: [sample] },
  );

  const start = await handleHook(
    "codex",
    { hook_event_name: "SessionStart", session_id: "1234", cwd: "/work/app" },
    fn,
    () => [42],
  );
  expect(start).toEqual({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: expect.stringContaining("app-1234@mac"),
    },
  });

  const stop = await handleHook("codex", { hook_event_name: "Stop", session_id: "1234", cwd: "/work/app" }, fn);
  expect(stop).toEqual({ decision: "block", reason: expect.stringContaining("hello") });

  const sub = await handleHook(
    "claude",
    { hook_event_name: "PostToolUse", session_id: "1234", cwd: "/work/app", agent_id: "sub-1" },
    fn,
  );
  expect(sub).toBeUndefined();
  expect(calls.map((c) => c.op)).toEqual(["register", "take"]);
});

test("antigravity SessionStart injects systemMessage and falls back to workspacePaths", async () => {
  const { fn, calls } = stub(() => ({ address: "repo-abcd@mac", messages: [sample] }));
  const result = await handleHook(
    "antigravity",
    {
      hookEventName: "SessionStart",
      conversationId: "abcd",
      rootConversationId: "abcd",
      workspacePaths: ["/work/repo"],
    },
    fn,
    () => [99],
  );

  expect(calls[0]).toEqual({
    op: "register",
    params: {
      harness: "antigravity",
      session: "abcd",
      cwd: "/work/repo",
      name: process.env.AGENT_MESSAGE_NAME,
      ancestors: [99],
    },
    options: undefined,
  });
  expect(result).toEqual({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: expect.stringMatching(/repo-abcd@mac[\s\S]*hello/),
        },
      },
    ],
  });
});

test("antigravity PreInvocation returns empty object when idle and systemMessage when mail arrives", async () => {
  let queue: Message[] = [];
  const { fn } = stub(() => ({ messages: queue }));
  const payload = { hookEventName: "PreInvocation", conversationId: "abcd", cwd: "/work/repo" };

  expect(await handleHook("antigravity", payload, fn)).toEqual({});

  queue = [sample];
  expect(await handleHook("antigravity", payload, fn)).toEqual({
    injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("hello") } }],
  });
});

test("antigravity Stop continues on NO_TOOL_CALL and ignores canceled or errored turns", async () => {
  const { fn, calls } = stub(() => ({ messages: [sample] }));

  expect(
    await handleHook(
      "antigravity",
      { hookEventName: "Stop", conversationId: "abcd", cwd: "/work/repo", terminationReason: "USER_CANCELED" },
      fn,
    ),
  ).toEqual({});
  expect(calls).toHaveLength(0);

  expect(
    await handleHook(
      "antigravity",
      { hookEventName: "Stop", conversationId: "abcd", cwd: "/work/repo", terminationReason: "NO_TOOL_CALL" },
      fn,
    ),
  ).toEqual({ decision: "continue", reason: expect.stringContaining("hello") });
  expect(calls[0]?.params).toEqual({
    caller: { harness: "antigravity", session: "abcd", cwd: "/work/repo" },
    turn: "ending",
  });
});

test("antigravity hooks ignore subagent conversations", async () => {
  const { fn, calls } = stub(() => ({ messages: [sample] }));
  const result = await handleHook(
    "antigravity",
    { hookEventName: "PreInvocation", conversationId: "child", rootConversationId: "root", cwd: "/work/repo" },
    fn,
  );
  expect(result).toEqual({});
  expect(calls).toHaveLength(0);
});

test("inner harness hooks no-op when a different outer AGENT_MESSAGE_HARNESS is active", async () => {
  const { fn, calls } = stub((op) =>
    op === "register" ? { address: "app-1234@mac", messages: [] } : { messages: [sample] },
  );
  const outerEnv = { AGENT_MESSAGE_HARNESS: "host-app" };

  expect(
    await handleHook(
      "claude",
      { hook_event_name: "SessionStart", session_id: "1234", cwd: "/work/app" },
      fn,
      () => [42],
      outerEnv,
    ),
  ).toBeUndefined();
  expect(
    await handleHook(
      "codex",
      { hook_event_name: "Stop", session_id: "1234", cwd: "/work/app" },
      fn,
      () => [42],
      outerEnv,
    ),
  ).toBeUndefined();
  expect(
    await handleHook(
      "antigravity",
      { hookEventName: "SessionStart", conversationId: "abcd", cwd: "/work/repo" },
      fn,
      () => [42],
      outerEnv,
    ),
  ).toEqual({});
  expect(calls).toHaveLength(0);

  // Matching AGENT_MESSAGE_HARNESS runs normally.
  const matching = await handleHook(
    "claude",
    { hook_event_name: "SessionStart", session_id: "1234", cwd: "/work/app" },
    fn,
    () => [42],
    { AGENT_MESSAGE_HARNESS: "claude" },
  );
  expect(matching).toEqual({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: expect.stringContaining("app-1234@mac"),
    },
  });
  expect(calls.map((c) => c.op)).toEqual(["register"]);
});

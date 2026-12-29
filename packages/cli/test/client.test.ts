import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCli } from "../scripts/build.ts";
import { defaultCliCommand } from "../src/paths.ts";

const cliDir = join(import.meta.dir, "..");
const rootDir = resolve(cliDir, "../..");
const scratch = mkdtempSync(join(tmpdir(), "am-client-"));
const testDist = join(scratch, "dist");

function collectDts(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectDts(full, out);
    else if (entry.isFile() && entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

beforeAll(() => {
  buildCli(testDist);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("build emits standalone client bundle and declarations without workspace imports", () => {
  expect(existsSync(join(testDist, "agent-message.js"))).toBe(true);
  expect(existsSync(join(testDist, "client.js"))).toBe(true);
  expect(existsSync(join(testDist, "cli/src/client.d.ts"))).toBe(true);
  expect(existsSync(join(testDist, "protocol/src/message.d.ts"))).toBe(true);

  const dtsFiles = collectDts(testDist);
  expect(dtsFiles.length).toBeGreaterThan(0);
  for (const file of dtsFiles) {
    const content = readFileSync(file, "utf8");
    expect(content).not.toContain("@agent-message/protocol");
  }

  // Verify an external TypeScript consumer resolves `@ricky9w/agent-message/client` with strict checking.
  const consumerDir = join(scratch, "consumer");
  const pkgDir = join(consumerDir, "node_modules/@ricky9w/agent-message");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), readFileSync(join(cliDir, "package.json")));
  symlinkSync(testDist, join(pkgDir, "dist"));
  writeFileSync(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["index.ts"],
    }),
  );
  writeFileSync(
    join(consumerDir, "index.ts"),
    `import { createClient, ApiError, reconnectDelay, toName, renderInbox, type AgentInfo, type Message } from "@ricky9w/agent-message/client";
const client = createClient({ command: ["/usr/bin/agent-message"] });
const info: AgentInfo = { name: toName("Host App"), harness: "host-app", cwd: "/work", online: true };
const msg: Message = { id: "1", from: "a@b", to: "c@d", body: "hi", sentAt: 0 };
void [client, ApiError, reconnectDelay(0), renderInbox([msg]), info];
`,
  );

  const tsc = resolve(rootDir, "node_modules/.bin/tsc");
  const check = Bun.spawnSync([tsc, "-p", join(consumerDir, "tsconfig.json")], {
    cwd: consumerDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ code: check.exitCode, stdout: check.stdout.toString(), stderr: check.stderr.toString() }).toEqual({
    code: 0,
    stdout: "",
    stderr: "",
  });
});

test("defaultCliCommand throws instead of falling back to process.argv[1] when sibling CLI is missing", () => {
  expect(() => defaultCliCommand(scratch)).toThrow("pass `command` to `createClient({ command })`");
});

test("dist/client.js starts the node from an external host process and enforces managed identity", async () => {
  const home = join(scratch, "home");
  const hostScript = join(scratch, "fake-host.ts");
  const cliBin = join(testDist, "agent-message.js");
  const clientMod = join(testDist, "client.js");

  // Run from an unrelated script whose process.argv[1] is NOT agent-message.
  writeFileSync(
    hostScript,
    `
import { createClient } from ${JSON.stringify(clientMod)};

const home = ${JSON.stringify(home)};
const cliBin = ${JSON.stringify(cliBin)};
const client = createClient({ home });
const abort = new AbortController();

async function runCli(args: string[], extraEnv: Record<string, string>) {
  const child = Bun.spawn([process.execPath, cliBin, ...args], {
    env: { ...process.env, AGENT_MESSAGE_HOME: home, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), code };
}

try {
  const stream = client.attach(
    { harness: "host-app", session: "main-1", cwd: "/work", name: "host-app", pid: 0 },
    abort.signal,
  );
  const first = await stream.next();
  if (first.done || first.value.type !== "attached") throw new Error("expected attached event");

  // Main session CLI succeeds with managed env.
  const mainWhoami = await runCli(["whoami"], {
    AGENT_MESSAGE_HARNESS: "host-app",
    AGENT_MESSAGE_SESSION: "main-1",
  });
  if (mainWhoami.code !== 0 || !mainWhoami.stdout.startsWith("host-app@")) {
    throw new Error(\`unexpected main whoami: \${JSON.stringify(mainWhoami)}\`);
  }

  // Child session with inner CLAUDE_CODE_SESSION_ID and --as override is refused cleanly.
  const threadSend = await runCli(["send", "host-app", "hi", "--as", "host-app"], {
    AGENT_MESSAGE_HARNESS: "host-app",
    AGENT_MESSAGE_SESSION: "worker-99",
    CLAUDE_CODE_SESSION_ID: "inner-claude",
  });
  if (threadSend.code === 0 || !threadSend.stderr.includes("Ask the session that started it, or the user, to pass the message on.")) {
    throw new Error(\`unexpected thread send: \${JSON.stringify(threadSend)}\`);
  }

  // External sender messages host-app -> wake -> peek twice -> ack -> empty.
  const sent = await runCli(["send", "host-app", "hello host", "--as", "reviewer"], {});
  if (sent.code !== 0) throw new Error(\`send failed: \${sent.stderr}\`);

  const wake = await stream.next();
  if (wake.done || wake.value.type !== "wake" || wake.value.pending !== 1) {
    throw new Error(\`expected wake event, got \${JSON.stringify(wake)}\`);
  }

  const caller = { harness: "host-app", session: "main-1", managed: true };
  const peek1 = await client.rpc("peek", { caller });
  const peek2 = await client.rpc("peek", { caller });
  if (peek1.messages.length !== 1 || peek2.messages.length !== 1 || peek1.messages[0]?.body !== "hello host") {
    throw new Error(\`unexpected peek results: \${JSON.stringify({ peek1, peek2 })}\`);
  }

  const acked = await client.rpc("ack", { caller, ids: [peek1.messages[0]!.id] });
  const peek3 = await client.rpc("peek", { caller });
  if (acked.acked !== 1 || peek3.messages.length !== 0) {
    throw new Error(\`unexpected ack results: \${JSON.stringify({ acked, peek3 })}\`);
  }

  // A quiet message is announced instead of waking, and is recorded the same way: notice -> peek -> ack -> empty.
  const quiet = await runCli(["send", "host-app", "release is live", "--quiet", "--as", "reviewer"], {});
  if (quiet.code !== 0 || !quiet.stdout.includes("not woken")) {
    throw new Error(\`unexpected quiet send: \${JSON.stringify(quiet)}\`);
  }
  const notice = await stream.next();
  if (notice.done || notice.value.type !== "notice" || notice.value.pending !== 1) {
    throw new Error(\`expected notice event, got \${JSON.stringify(notice)}\`);
  }
  const peek4 = await client.rpc("peek", { caller });
  if (peek4.messages.length !== 1 || peek4.messages[0]?.quiet !== true) {
    throw new Error(\`unexpected quiet peek: \${JSON.stringify(peek4)}\`);
  }
  await client.rpc("ack", { caller, ids: [peek4.messages[0]!.id] });

  // The next event is the wake of the next normal message, so nothing else was sent in between.
  await runCli(["send", "host-app", "release failed", "--as", "reviewer"], {});
  const next = await stream.next();
  const peek5 = await client.rpc("peek", { caller });
  if (next.done || next.value.type !== "wake" || next.value.pending !== 1 || "quiet" in peek5.messages[0]!) {
    throw new Error(\`expected wake event, got \${JSON.stringify({ next, peek5 })}\`);
  }

  console.log(JSON.stringify({ ok: true, address: first.value.address }));
} finally {
  abort.abort();
  await client.rpc("stop", {}, { start: false }).catch(() => {});
}
`,
  );

  const run = Bun.spawn([process.execPath, hostScript], {
    cwd: scratch,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, address: expect.stringMatching(/^host-app@/) });
});

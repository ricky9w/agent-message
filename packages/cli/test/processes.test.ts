import { expect, test } from "bun:test";
import { isRunning, listProcesses, owningProcess, parseProcesses } from "../src/processes.ts";

const processes = parseProcesses(`
    1     0 Sun Nov 29 08:58:35 2026     /sbin/launchd
  100     1 Sun Nov 29 09:00:00 2026     claude
  110   100 Sun Nov 29 09:01:00 2026     /bin/zsh
  120   110 Sun Nov 29 09:01:01 2026     claude
  121   120 Sun Nov 29 09:01:02 2026     sh
  130   110 Sun Nov 29 09:02:00 2026     agy
  140   110 Sun Nov 29 09:02:30 2026     codex
  200     1 Sun Nov 29 09:03:00 2026     /Applications/An App.app/Contents/bin/language_server
  210   200 Sun Nov 29 09:03:01 2026     -zsh
`);

test("a hook belongs to the nearest process that is not a shell", () => {
  const child = { pid: 120, startedAt: Date.UTC(2026, 10, 29, 9, 1, 1) };
  expect(owningProcess("claude", 121, processes)).toEqual(child);
  expect(owningProcess("claude", 120, processes)).toEqual(child);
  expect(owningProcess("antigravity", 130, processes)?.pid).toBe(130);
  expect(owningProcess("claude", 999, processes)).toBeUndefined();
});

test("a process that serves many sessions stands for none of them", () => {
  expect(owningProcess("antigravity", 210, processes)).toBeUndefined();
  expect(owningProcess("codex", 140, processes, () => "codex exec hello")?.pid).toBe(140);
  expect(owningProcess("codex", 140, processes, () => "/opt/codex app-server --listen unix://")).toBeUndefined();
});

test("a process is recognised by its id and its start", () => {
  const { pid, startedAt } = processes.get(100)!;
  expect(isRunning({ pid, startedAt: startedAt + 1000 }, processes)).toBe(true);
  expect(isRunning({ pid, startedAt: startedAt - 60_000 }, processes)).toBe(false);
  expect(isRunning({ pid: 999, startedAt }, processes)).toBe(false);
});

test("a machine where ps cannot run has no known processes", () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    expect(listProcesses().size).toBe(0);
    expect(owningProcess("claude", 1)).toBeUndefined();
  } finally {
    process.env.PATH = path;
  }
});

test("reads this machine's processes", () => {
  const self = listProcesses().get(process.pid);
  expect(self?.parent).toBe(process.ppid);
  expect(Math.abs(self!.startedAt - Date.now())).toBeLessThan(10 * 60_000);
});

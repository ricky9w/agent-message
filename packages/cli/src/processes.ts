import { basename } from "node:path";
import type { ProcessRef } from "./api.ts";

type Row = ProcessRef & { parent: number; command: string };

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"]);

/** `ps` derives start times from the uptime on Linux, so two readings of one process may differ by a second. */
const START_TOLERANCE_MS = 2_000;

/** Parses the output of `ps -axo pid=,ppid=,lstart=,comm=` taken in UTC and the C locale. */
export function parseProcesses(output: string): Map<number, Row> {
  const rows = new Map<number, Row>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w+ \w+ +\d+ [\d:]+ \d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    rows.set(pid, {
      pid,
      parent: Number(match[2]),
      startedAt: Date.parse(`${match[3]} UTC`),
      command: basename(match[4]!).replace(/^-/, ""),
    });
  }
  return rows;
}

export function listProcesses(): Map<number, Row> {
  const { stdout } = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,lstart=,comm="], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  return parseProcesses(stdout.toString());
}

/**
 * The harness process that started a hook: the nearest ancestor that is not a shell. Going further up would
 * reach the session that this one was started from. Undefined for the Antigravity App, where one process serves
 * every conversation and says nothing about a single one; only the `agy` CLI runs a conversation of its own.
 */
export function owningProcess(harness: string, from: number, processes = listProcesses()): ProcessRef | undefined {
  let row = processes.get(from);
  while (row && SHELLS.has(row.command)) row = processes.get(row.parent);
  if (!row || (harness === "antigravity" && row.command !== "agy")) return undefined;
  return { pid: row.pid, startedAt: row.startedAt };
}

/** Whether the process still runs, as opposed to being gone or its id having passed to another one. */
export function isRunning({ pid, startedAt }: ProcessRef, processes: ReadonlyMap<number, ProcessRef>): boolean {
  const current = processes.get(pid);
  return current !== undefined && Math.abs(current.startedAt - startedAt) <= START_TOLERANCE_MS;
}

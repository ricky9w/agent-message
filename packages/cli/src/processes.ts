import { basename } from "node:path";
import type { HarnessProcess, ProcessRef } from "./api.ts";

type Row = ProcessRef & { parent: number; command: string };

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"]);

/** The commands `codex app-server` and `agy acp`, after any options: servers that hold several sessions at once. */
const SERVER = /^\S+(\s+-\S+(\s+[^\s-]\S*)?)*\s+(app-server|acp)(\s|$)/;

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

/** Output of `ps`, or nothing if it is missing, forbidden (as in some sandboxes) or fails half-way. */
function ps(...args: string[]): string {
  try {
    const { stdout, exitCode } = Bun.spawnSync(["ps", ...args], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    return exitCode === 0 ? stdout.toString() : "";
  } catch {
    return "";
  }
}

/** The processes of this machine. Empty if they cannot be read. */
export const listProcesses = (): Map<number, Row> => parseProcesses(ps("-axo", "pid=,ppid=,lstart=,comm="));

const argumentsOf = (pid: number): string => ps("-o", "args=", "-p", String(pid));

/**
 * The harness process that started a hook: the nearest ancestor that is not a shell. Going further up would
 * reach the session that this one was started from. Undefined for the Antigravity App, whose conversations
 * outlive its process.
 */
export function owningProcess(
  harness: string,
  from: number,
  processes = listProcesses(),
  args = argumentsOf,
): HarnessProcess | undefined {
  let row = processes.get(from);
  while (row && SHELLS.has(row.command)) row = processes.get(row.parent);
  if (!row || (harness === "antigravity" && row.command !== "agy")) return undefined;
  const shared = harness !== "claude" && SERVER.test(args(row.pid));
  return { pid: row.pid, startedAt: row.startedAt, ...(shared ? { shared } : {}) };
}

/** Whether both name the same process, and not one that got the id of another. */
export const isSame = (a: ProcessRef, b: ProcessRef): boolean =>
  a.pid === b.pid && Math.abs(a.startedAt - b.startedAt) <= START_TOLERANCE_MS;

/** Whether the process still runs, as opposed to being gone or its id having passed to another one. */
export function isRunning(process: ProcessRef, processes: ReadonlyMap<number, ProcessRef>): boolean {
  const current = processes.get(process.pid);
  return current !== undefined && isSame(current, process);
}

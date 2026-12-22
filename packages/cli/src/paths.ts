import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Resolves the directory holding the node's database, identity, socket and log. */
export const resolveHome = (override?: string): string =>
  override ??
  process.env.AGENT_MESSAGE_HOME ??
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-message");

/** Resolves all node file paths under `override` (or the current environment's home). */
export function pathsFor(override?: string) {
  const dir = resolveHome(override);
  return {
    home: dir,
    socketPath: join(dir, "node.sock"),
    databasePath: join(dir, "node.db"),
    identityPath: join(dir, "identity.json"),
    logPath: join(dir, "node.log"),
  };
}

/** Directory holding the node's database, identity, socket and log. */
export const { home, socketPath, databasePath, identityPath, logPath } = pathsFor();

/** Unix socket paths are limited to about 104 bytes on macOS and 108 on Linux. */
const MAX_SOCKET_PATH_BYTES = 100;

export function prepareHome(dir: string = home): void {
  const socket = join(dir, "node.sock");
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`AGENT_MESSAGE_HOME is too long for a Unix socket path: ${dir}`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * Command that launches the CLI even when imported as `@ricky9w/agent-message/client`
 * inside another host process whose `process.argv[1]` is not `agent-message`.
 */
export function defaultCliCommand(dir: string | undefined = import.meta.dirname): string[] {
  if (dir) {
    for (const entry of ["agent-message.js", "main.ts"]) {
      const candidate = join(dir, entry);
      if (existsSync(candidate)) return [process.execPath, candidate];
    }
  }
  throw new Error("Cannot locate the agent-message CLI; pass `command` to `createClient({ command })`.");
}

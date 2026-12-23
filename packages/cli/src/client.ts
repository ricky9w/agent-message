import { closeSync, openSync } from "node:fs";
import { isName as protocolIsName, toName as protocolToName } from "@agent-message/protocol";
import { type Api, ApiError, type AttachEvent, type Op, type Session } from "./api.ts";
import { defaultCliCommand, pathsFor, prepareHome } from "./paths.ts";

export {
  type AgentInfo,
  type Api,
  ApiError,
  type AttachEvent,
  type Caller,
  type DeviceStatus,
  type Message,
  type NetworkStatus,
  type Op,
  type Peer,
  type Session,
} from "./api.ts";
export { reconnectDelay, STABLE_MS } from "./reconnect.ts";
export { CHANNEL_INSTRUCTIONS, renderInbox, renderIntro, renderMessage, renderWake } from "./render.ts";

export function isName(value: unknown): value is string {
  return protocolIsName(value);
}

export function toName(text: string): string {
  return protocolToName(text);
}

const START_TIMEOUT_MS = 10_000;

/** Thrown when the node is not running and the caller asked not to start it. */
export class NodeUnavailable extends Error {}

export type ClientOptions = {
  /** Command that runs the `agent-message` CLI (for example `["/path/to/agent-message"]`). */
  command?: readonly string[];
  /** Overrides `AGENT_MESSAGE_HOME` for this client and any node it starts. */
  home?: string;
};

export type Client = {
  /** Calls the node. By default the node is started first if it is not running. */
  rpc: <K extends Op>(op: K, params: Api[K]["params"], options?: { start?: boolean }) => Promise<Api[K]["result"]>;
  /** Attaches to the node as a push channel and yields its events until the stream ends or `signal` aborts. */
  attach: (session: Session & { pid: number }, signal: AbortSignal) => AsyncGenerator<AttachEvent>;
};

/** Creates a local node client that talks to `node.sock` and starts the node on demand. */
export function createClient(options: ClientOptions = {}): Client {
  const post = (socket: string, path: string, body: unknown, signal?: AbortSignal) =>
    fetch(`http://localhost${path}`, { unix: socket, method: "POST", body: JSON.stringify(body), signal });

  /** Launches the node in the background and waits until it answers. */
  async function startNode(dir: string, socket: string, logFile: string): Promise<void> {
    prepareHome(dir);
    const log = openSync(logFile, "a");
    try {
      const cmd = options.command ? [...options.command] : defaultCliCommand();
      const env = options.home ? { ...process.env, AGENT_MESSAGE_HOME: dir } : process.env;
      Bun.spawn([...cmd, "node", "run"], {
        stdin: "ignore",
        stdout: log,
        stderr: log,
        detached: true,
        env,
      }).unref();
    } finally {
      closeSync(log);
    }
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await Bun.sleep(50);
      if (
        await post(socket, "/rpc", { op: "ping", params: {} }).then(
          (response) => response.ok,
          () => false,
        )
      )
        return;
    }
    throw new Error(`The agent-message node did not start; see ${logFile}`);
  }

  /** `fetch` rejects before any response when nothing listens on the socket. */
  async function connect(path: string, body: unknown, start: boolean, signal?: AbortSignal): Promise<Response> {
    const { home: dir, socketPath: socket, logPath: logFile } = pathsFor(options.home);
    try {
      return await post(socket, path, body, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!start) throw new NodeUnavailable("The agent-message node is not running");
    }
    await startNode(dir, socket, logFile);
    return post(socket, path, body, signal);
  }

  async function clientRpc<K extends Op>(
    op: K,
    params: Api[K]["params"],
    { start = true } = {},
  ): Promise<Api[K]["result"]> {
    const response = await connect("/rpc", { op, params }, start);
    const body = (await response.json()) as { result: Api[K]["result"] } | { error: { code: string; message: string } };
    if ("error" in body) throw new ApiError(body.error.code, body.error.message);
    return body.result;
  }

  async function* clientAttach(session: Session & { pid: number }, signal: AbortSignal): AsyncGenerator<AttachEvent> {
    const response = await connect("/attach", session, true, signal);
    if (!response.ok) {
      const { error } = (await response.json()) as { error: { code: string; message: string } };
      throw new ApiError(error.code, error.message);
    }
    if (!response.body) throw new Error("Attach failed: the node sent no stream");
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line) yield JSON.parse(line) as AttachEvent;
    }
  }

  return { rpc: clientRpc, attach: clientAttach };
}

const defaultClient = createClient();

/** Calls the node. By default the node is started first if it is not running. */
export const rpc: Client["rpc"] = defaultClient.rpc;

/** Attaches to the node as a push channel and yields its events until the stream ends or `signal` aborts. */
export const attach: Client["attach"] = defaultClient.attach;

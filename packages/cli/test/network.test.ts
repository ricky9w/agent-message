import { afterEach, expect, test } from "bun:test";
import {
  type AgentInfo,
  applyEntry,
  createEntry,
  createIdentity,
  type DeviceFrame,
  type Envelope,
  type Identity,
  type RelayFrame,
} from "@agent-message/protocol";
import type { ServerWebSocket } from "bun";
import { Network } from "../src/network.ts";
import { Store } from "../src/store.ts";
import { until } from "./until.ts";

const NOW = 1_000_000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Two devices of one network on a relay that keeps what `sender` sends until the test delivers it. */
async function pair() {
  const sender = await createIdentity("sender");
  const receiver = await createIdentity("receiver");
  const founding = await createEntry(undefined, "add", sender.device, sender, NOW);
  const admission = await createEntry(await applyEntry(undefined, founding), "add", receiver.device, sender, NOW);
  const entries = [founding, admission];

  const sockets = new Map<string, ServerWebSocket<string>>();
  const held: Envelope[] = [];
  const relay = Bun.serve<string>({
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === "/v1/roster") return Response.json({ entries: [] });
      const isSender = request.headers.get("authorization")?.includes(sender.device.id);
      server.upgrade(request, { data: isSender ? sender.device.id : receiver.device.id });
    },
    websocket: {
      open(socket) {
        sockets.set(socket.data, socket);
        const other = socket.data === sender.device.id ? receiver.device.id : sender.device.id;
        socket.send(JSON.stringify({ t: "hello", roster: entries.length, online: [other] } satisfies RelayFrame));
      },
      message(socket, data) {
        const frame = JSON.parse(String(data)) as DeviceFrame;
        if (frame.t === "send" && socket.data === sender.device.id) held.push(frame.envelope);
      },
    },
  });
  cleanups.push(() => relay.stop(true));

  const received: string[] = [];
  const connect = async (identity: Identity, agents: () => AgentInfo[]) => {
    const store = new Store(":memory:");
    store.appendRoster(entries, 0);
    store.set("relay", relay.url.href);
    const network = new Network(
      store,
      identity,
      { agents, receive: (message) => void received.push(message.id) },
      // The clock stands still: everything here happens within one millisecond.
      () => NOW,
    );
    cleanups.push(() => network.close());
    await network.start();
    return network;
  };
  return { sender, receiver, sockets, held, received, connect };
}

const agent = (name: string): AgentInfo => ({ name, harness: "test", cwd: "", online: true });

test.each([
  ["in order", (lists: Envelope[]) => lists],
  ["in reverse", (lists: Envelope[]) => lists.toReversed()],
])("of agent lists made in the same millisecond, the last one counts when they arrive %s", async (_, arrange) => {
  const { sender, receiver, sockets, held, received, connect } = await pair();
  const agents: AgentInfo[] = [];
  const to = await connect(receiver, () => []);
  await until(() => sockets.has(receiver.device.id), "the receiver to connect");
  const from = await connect(sender, () => [...agents]);
  await until(() => held.length === 1, "the list sent on connecting");
  for (const name of ["one", "two", "three"]) {
    agents.push(agent(name));
    from.announce();
    await until(() => held.length === agents.length + 1, `the list with "${name}"`);
  }
  // Frames are handled in order, so once this message is in, so are the lists before it.
  const message = { id: "last", from: "one@sender", to: "any@receiver", body: "", sentAt: NOW };
  await from.send("receiver", "any", message, () => {});
  const last = await until(() => held[agents.length + 1], "the message");

  for (const envelope of [...arrange(held.slice(0, -1)), last]) {
    sockets.get(receiver.device.id)?.send(JSON.stringify({ t: "deliver", envelope } satisfies RelayFrame));
  }
  await until(() => received.length, "the receiver to handle everything");
  expect(to.peers().map((peer) => peer.name)).toEqual(["one", "two", "three"]);
});

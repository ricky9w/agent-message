import { expect, test } from "bun:test";
import type { Peer } from "../src/api.ts";
import { renderPeers } from "../src/render.ts";

const MINUTE = 60_000;
const NOW = 100 * 24 * 60 * MINUTE;

const peer = (name: string, device: string, minutesAgo?: number): Peer => ({
  name,
  device,
  address: `${name}@${device}`,
  harness: "claude",
  cwd: "/work/app",
  online: true,
  state: "live",
  ...(minutesAgo === undefined ? {} : { activeAt: NOW - minutesAgo * MINUTE }),
});

test("peers are listed by recent activity, with a limit for each device", () => {
  const peers = [
    peer("old", "mac", 3 * 24 * 60),
    peer("recent", "mac", 5),
    peer("middle", "mac", 90),
    peer("silent", "mini"),
  ];
  const all = renderPeers(peers, NOW).split("\n");
  expect(all.map((line) => line.split(/\s+/).slice(0, 4).join(" "))).toEqual([
    "ADDRESS HARNESS STATE ACTIVE",
    "recent@mac claude live 5m",
    "middle@mac claude live 1h",
    "old@mac claude live 3d",
    "silent@mini claude live -",
  ]);

  const short = renderPeers(peers, NOW, 2);
  expect(short).not.toContain("old@mac");
  // A device with few agents is not crowded out by one with many.
  expect(short).toContain("silent@mini");
  expect(short).toContain("1 less recently active not shown. Run `agent-message peers --all`");
  expect(renderPeers([], NOW)).toBe("No agents are registered.");
});

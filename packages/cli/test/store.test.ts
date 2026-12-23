import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

test("a database from before processes were recorded is upgraded in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-store-"));
  try {
    const path = join(dir, "node.db");
    const old = new Database(path, { create: true });
    old.exec(`CREATE TABLE agents (name TEXT PRIMARY KEY, harness TEXT NOT NULL, session TEXT NOT NULL,
        cwd TEXT NOT NULL, open INTEGER NOT NULL, seen_at INTEGER NOT NULL, UNIQUE (harness, session));
      INSERT INTO agents VALUES ('app-1a2b', 'claude', 's1', '/work/app', 1, 5)`);
    old.close();

    const agent = { name: "app-1a2b", harness: "claude", session: "s1", cwd: "/work/app", open: true, seenAt: 5 };
    const first = new Store(path);
    expect(first.agents()).toEqual([agent]);
    first.saveAgent({ ...agent, process: { pid: 7, startedAt: 9 } });
    first.close();

    const second = new Store(path);
    expect(second.agent("app-1a2b")).toEqual({ ...agent, process: { pid: 7, startedAt: 9 } });
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

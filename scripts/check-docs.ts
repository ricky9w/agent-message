#!/usr/bin/env bun
/** Verifies that versions, plugin manifests, documented repo paths, and documented CLI subcommands match the codebase. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const errors: string[] = [];
const fail = (message: string) => errors.push(message);
const readJson = (rel: string): Record<string, unknown> => JSON.parse(readFileSync(join(root, rel), "utf8"));

// 1. Plugin manifest versions, marketplace targets, JSON validity, and single SKILL.md.
const cliVersion = readJson("packages/cli/package.json").version;
const pluginManifests = [
  "plugins/agent-message/.claude-plugin/plugin.json",
  "plugins/agent-message/.codex-plugin/plugin.json",
  "plugins/agent-message/.antigravity-plugin/plugin.json",
];

for (const manifestPath of pluginManifests) {
  if (!existsSync(join(root, manifestPath))) {
    fail(`Missing plugin manifest: ${manifestPath}`);
    continue;
  }
  const manifest = readJson(manifestPath);
  if (manifest.version !== cliVersion) {
    fail(`${manifestPath} version is ${String(manifest.version)}, expected ${String(cliVersion)}`);
  }
  const pluginRoot = dirname(dirname(join(root, manifestPath)));
  for (const key of ["hooks", "skills"] as const) {
    const value = manifest[key];
    if (typeof value === "string" && !existsSync(resolve(pluginRoot, value))) {
      fail(`${manifestPath} ${key} target does not exist: ${value}`);
    }
  }
}

for (const marketplacePath of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
  const marketplace = readJson(marketplacePath);
  const plugins = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
  for (const entry of plugins) {
    const source = (entry as { source?: string | { path?: string } }).source;
    const rel = typeof source === "string" ? source : source?.path;
    if (!rel || !existsSync(resolve(root, rel))) {
      fail(`${marketplacePath} plugin source does not exist: ${String(rel)}`);
    }
  }
}

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });

const pluginFiles = walk(join(root, "plugins"));
for (const file of pluginFiles) {
  if (file.endsWith(".json")) JSON.parse(readFileSync(file, "utf8"));
}
const skillFiles = pluginFiles.filter((file) => file.endsWith("/SKILL.md"));
if (skillFiles.length !== 1) fail(`Expected 1 SKILL.md under plugins/, found ${skillFiles.length}`);

// 2. CLI command and subcommand inventory from packages/cli/src/main.ts.
const mainSource = readFileSync(join(root, "packages/cli/src/main.ts"), "utf8");
const extractCases = (fnName: string): Set<string> => {
  const match = new RegExp(`async function ${fnName}\\([^)]*\\)[^{]*\\{([\\s\\S]*?)\\n\\}`).exec(mainSource);
  if (!match) {
    fail(`Could not parse switch cases from ${fnName}() in packages/cli/src/main.ts`);
    return new Set();
  }
  return new Set(Array.from(match[1]!.matchAll(/case "([a-z-]+)":/g), (m) => m[1]!));
};

const topCommands = extractCases("main");
const subCommands = new Map<string, Set<string>>([
  ["relay", extractCases("relay")],
  ["devices", extractCases("devices")],
  ["node", extractCases("node")],
]);

// 3. Check markdown docs: relative links, main-branch GitHub URLs, backticked repo paths, and CLI commands.
const docs = [
  "README.md",
  "ARCHITECTURE.md",
  "AGENTS.md",
  ...readdirSync(join(root, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
  "plugins/agent-message/skills/agent-message/SKILL.md",
];

const topDirs = /^(?:packages|plugins|docs|scripts|e2e|\.claude-plugin|\.agents)\/[A-Za-z0-9._/-]+$/;

for (const doc of docs) {
  const content = readFileSync(join(root, doc), "utf8");
  const docDir = dirname(join(root, doc));

  for (const [, rawTarget] of content.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    if (/^(?:https?:|mailto:|antigravity:|#)/.test(rawTarget!)) continue;
    const target = rawTarget!.split("#")[0]!;
    if (target && !existsSync(resolve(docDir, target))) {
      fail(`${doc}: broken relative link (${rawTarget})`);
    }
  }

  for (const [, repoPath] of content.matchAll(
    /https:\/\/(?:github\.com\/ricky9w\/agent-message\/(?:blob|tree)|raw\.githubusercontent\.com\/ricky9w\/agent-message)\/main\/([A-Za-z0-9._/-]+)/g,
  )) {
    const clean = repoPath!.replace(/[.,;:]+$/, "");
    if (!existsSync(join(root, clean))) {
      fail(`${doc}: GitHub main URL points to missing path (${clean})`);
    }
  }

  for (const [, code] of content.matchAll(/`([^`\n]+)`/g)) {
    const trimmed = code!.trim();
    if (topDirs.test(trimmed) && !existsSync(join(root, trimmed))) {
      fail(`${doc}: backticked repo path does not exist (${trimmed})`);
    }
  }

  const checkCommand = (cmd: string, sub?: string) => {
    if (!topCommands.has(cmd)) {
      fail(`${doc}: unknown CLI command "agent-message ${cmd}"`);
      return;
    }
    const allowedSubs = subCommands.get(cmd);
    if (allowedSubs && sub && !allowedSubs.has(sub)) {
      fail(`${doc}: unknown CLI subcommand "agent-message ${cmd} ${sub}"`);
    }
  };

  for (const [, block] of content.matchAll(/```(?:sh|bash)\n([\s\S]*?)```/g)) {
    for (const rawLine of block!.split("\n")) {
      const line = rawLine.replace(/#.*$/, "");
      for (const [, cmd, sub] of line.matchAll(
        /(?:^[ \t]*|(?:&&|\|\||[;|])[ \t]*|\bexec[ \t]+)(?:[A-Z_]+=\S+[ \t]+)*agent-message[ \t]+([a-z][a-z0-9-]*)(?:[ \t]+([a-z][a-z0-9-]*))?/g,
      )) {
        checkCommand(cmd!, sub);
      }
    }
  }

  for (const [, code] of content.matchAll(/`([^`\n]+)`/g)) {
    const match = /^agent-message[ \t]+([a-z][a-z0-9-]*)(?:[ \t]+([a-z][a-z0-9-]*))?/.exec(code!.trim());
    if (match) checkCommand(match[1]!, match[2]);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`check-docs: ${error}`);
  process.exit(1);
}
console.log(`check-docs: ok (${docs.length} docs, ${pluginManifests.length} plugin manifests, version ${cliVersion})`);

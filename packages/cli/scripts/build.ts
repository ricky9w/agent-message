import { resolve } from "node:path";

const cliDir = resolve(import.meta.dirname, "..");
const rootDir = resolve(cliDir, "../..");
const defaultOutDir = resolve(cliDir, process.argv[2] ?? "dist");

export function buildCli(targetDir: string = defaultOutDir): void {
  for (const [entry, out] of [
    ["src/main.ts", "agent-message.js"],
    ["src/client.ts", "client.js"],
  ] as const) {
    const res = Bun.spawnSync(
      [process.execPath, "build", entry, "--target", "bun", "--outfile", resolve(targetDir, out)],
      { cwd: cliDir, stdout: "inherit", stderr: "inherit" },
    );
    if (res.exitCode !== 0) process.exit(res.exitCode);
  }
  const tsc = resolve(rootDir, "node_modules/.bin/tsc");
  const dts = Bun.spawnSync([tsc, "-p", "tsconfig.client.json", "--outDir", targetDir], {
    cwd: cliDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (dts.exitCode !== 0) process.exit(dts.exitCode);
}

if (import.meta.main) buildCli();

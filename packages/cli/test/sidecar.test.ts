import { expect, test } from "bun:test";
import {
  type AntigravityProject,
  archiveObstacle,
  ConversationServiceError,
  canWakeConversation,
  defaultTitle,
  extractFolders,
  formatProjects,
  isAttachEligible,
  isConversationOver,
  parseLaunchRequest,
  resolveModel,
  resolveProject,
} from "../src/sidecar.ts";

const projects: AntigravityProject[] = [
  { id: "p-app", name: "app", folders: ["/work/app"], isSidecar: false },
  { id: "p-api", name: "api", folders: ["/work/api"], isSidecar: false },
  {
    id: "p-web",
    name: "web",
    folders: ["/work/web", "/work/api"],
    isSidecar: false,
  },
  { id: "p-sidecar", name: "agent-message/bridge", folders: ["/work/app"], isSidecar: true },
  { id: "default-cli-project", name: "CLI Project", folders: [], isSidecar: false },
];

test("parseLaunchRequest handles projects query, JSON, header+body, frontmatter, and plain text", () => {
  expect(parseLaunchRequest("projects")).toEqual({ kind: "projects" });
  expect(parseLaunchRequest("LIST")).toEqual({ kind: "projects" });
  expect(parseLaunchRequest('{"action":"projects"}')).toEqual({ kind: "projects" });

  expect(parseLaunchRequest('{"project":"api","model":"neon","title":"Fix","name":"worker","prompt":"Do it"}')).toEqual(
    {
      kind: "launch",
      project: "api",
      model: "neon",
      title: "Fix",
      name: "worker",
      prompt: "Do it",
    },
  );

  expect(parseLaunchRequest('project: app\nmodel: neon-xhigh\ntitle: "Add feature"\n---\nLine 1\nLine 2')).toEqual({
    kind: "launch",
    project: "app",
    model: "neon-xhigh",
    title: "Add feature",
    name: undefined,
    prompt: "Line 1\nLine 2",
  });

  expect(parseLaunchRequest("---\nproject: api\n---\nImplement auth")).toEqual({
    kind: "launch",
    project: "api",
    model: undefined,
    title: undefined,
    name: undefined,
    prompt: "Implement auth",
  });

  expect(parseLaunchRequest("Just implement the parser")).toEqual({
    kind: "launch",
    prompt: "Just implement the parser",
  });
});

test("resolveProject matches by id, name, path, and sender cwd while skipping sidecar projects", () => {
  expect(resolveProject(projects, "p-api")).toEqual({ ok: true, project: projects[1]! });
  expect(resolveProject(projects, "APP")).toEqual({ ok: true, project: projects[0]! });
  expect(resolveProject(projects, "/work/app/packages/cli")).toEqual({
    ok: true,
    project: projects[0]!,
  });
  // Tie-break equal folder length by fewer folders (api over multi-folder web).
  expect(resolveProject(projects, undefined, "/work/api/src")).toEqual({ ok: true, project: projects[1]! });
  expect(resolveProject(projects, "agent-message/bridge").ok).toBe(false);
  expect(resolveProject(projects, "nonexistent").ok).toBe(false);
  expect(resolveProject(projects, undefined, "/tmp/other").ok).toBe(false);
});

test("extractFolders reads both folderUri and gitFolder.folderUri", () => {
  expect(
    extractFolders([
      { folderUri: "file:///work/one/" },
      { gitFolder: { folderUri: "file:///work/two%20words" } },
      { folderUri: "https://example.com" },
    ]),
  ).toEqual(["/work/one", "/work/two words"]);
});

test("resolveModel expands shortcuts and defaultTitle trims headings", () => {
  expect(resolveModel(undefined)).toBe("gemini-4-neon-high");
  expect(resolveModel("neon")).toBe("gemini-4-neon-high");
  expect(resolveModel("neon-xhigh")).toBe("gemini-4-neon-xhigh");
  expect(resolveModel("gemini-4-carbon-medium")).toBe("gemini-4-carbon-medium");
  expect(defaultTitle("## Fix the parser\n\nMore details")).toBe("Fix the parser");
  expect(formatProjects(projects)).not.toContain("agent-message/bridge");
  expect(formatProjects(projects)).not.toContain("default-cli-project");
});

test("isAttachEligible skips archived and expired unpinned conversations", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  expect(isAttachEligible({ id: "c1", state: { updateTime: "2026-12-17T12:00:00Z" } }, now, 7 * day)).toBe(true);
  expect(isAttachEligible({ id: "c2", state: { updateTime: "2026-12-01T12:00:00Z" } }, now, 7 * day)).toBe(false);
  expect(
    isAttachEligible(
      { id: "c3", annotations: { pinned: true }, state: { updateTime: "2026-12-01T12:00:00Z" } },
      now,
      7 * day,
    ),
  ).toBe(true);
  expect(isAttachEligible({ id: "c4", annotations: { archived: true, pinned: true } }, now, 7 * day)).toBe(false);
});

test("canWakeConversation only allows non-archived idle conversations", () => {
  expect(canWakeConversation({ state: { runState: "RUN_STATE_IDLE" } })).toBe(true);
  expect(canWakeConversation({ state: { runState: "RUN_STATE_RUNNING" } })).toBe(false);
  expect(canWakeConversation({ state: { runState: "RUN_STATE_CANCELLING" } })).toBe(false);
  expect(canWakeConversation({ annotations: { archived: true }, state: { runState: "RUN_STATE_IDLE" } })).toBe(false);
});

test("archive requests name addresses; anything else is a prompt", () => {
  expect(parseLaunchRequest("archive app-squat-ocean")).toEqual({ kind: "archive", addresses: ["app-squat-ocean"] });
  expect(parseLaunchRequest(" Archive app-squat-ocean@mac\n worker@mac ")).toEqual({
    kind: "archive",
    addresses: ["app-squat-ocean@mac", "worker@mac"],
  });
  for (const prompt of ["archive", "archive old logs", "Archive the build-output folder", "archive a/b-c"])
    expect(parseLaunchRequest(prompt)).toEqual({ kind: "launch", prompt });
});

test("only idle conversations that the bridge started are archived", () => {
  const metadata = { tags: ["agent-message"] };
  expect(archiveObstacle({ metadata, state: { runState: "RUN_STATE_IDLE" } })).toBeUndefined();
  expect(archiveObstacle({ metadata, annotations: { pinned: true } })).toBeUndefined();
  expect(archiveObstacle({ metadata, state: { runState: "RUN_STATE_RUNNING" } })).toContain("still running");
  expect(archiveObstacle({ state: { runState: "RUN_STATE_IDLE" } })).toContain("not started through");
});

test("a conversation is over when archived, or when the App no longer knows one it had", async () => {
  const over = (get: () => Promise<{ annotations?: { archived?: boolean } }>, known: boolean) =>
    isConversationOver(get, known);
  const missing = () => Promise.reject(new ConversationServiceError(404, "not found"));
  expect(await over(async () => ({ annotations: { archived: true } }), false)).toBe(true);
  expect(await over(async () => ({}), true)).toBe(false);
  expect(await over(missing, true)).toBe(true);
  // Never seen in the App: a conversation of the CLI, which registers the same way.
  expect(await over(missing, false)).toBe(false);
  await expect(over(() => Promise.reject(new ConversationServiceError(500, "busy")), true)).rejects.toThrow("busy");
});

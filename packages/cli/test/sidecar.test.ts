import { expect, test } from "bun:test";
import {
  type AntigravityProject,
  canWakeConversation,
  defaultTitle,
  extractFolders,
  formatProjects,
  isAttachEligible,
  parseLaunchRequest,
  resolveModel,
  resolveProject,
} from "../src/sidecar.ts";

const projects: AntigravityProject[] = [
  { id: "p-bma", name: "build-my-agent", folders: ["/work/build-my-agent"], isSidecar: false },
  { id: "p-erp", name: "erp-dev", folders: ["/work/erp-dev"], isSidecar: false },
  {
    id: "p-amz",
    name: "amazon-automation",
    folders: ["/work/amazon-automation", "/work/erp-dev"],
    isSidecar: false,
  },
  { id: "p-sidecar", name: "agent-message/bridge", folders: ["/work/build-my-agent"], isSidecar: true },
  { id: "default-cli-project", name: "CLI Project", folders: [], isSidecar: false },
];

test("parseLaunchRequest handles projects query, JSON, header+body, frontmatter, and plain text", () => {
  expect(parseLaunchRequest("projects")).toEqual({ kind: "projects" });
  expect(parseLaunchRequest("LIST")).toEqual({ kind: "projects" });
  expect(parseLaunchRequest('{"action":"projects"}')).toEqual({ kind: "projects" });

  expect(
    parseLaunchRequest('{"project":"erp-dev","model":"neon","title":"Fix","name":"worker","prompt":"Do it"}'),
  ).toEqual({
    kind: "launch",
    project: "erp-dev",
    model: "neon",
    title: "Fix",
    name: "worker",
    prompt: "Do it",
  });

  expect(
    parseLaunchRequest('project: build-my-agent\nmodel: neon-xhigh\ntitle: "Add feature"\n---\nLine 1\nLine 2'),
  ).toEqual({
    kind: "launch",
    project: "build-my-agent",
    model: "neon-xhigh",
    title: "Add feature",
    name: undefined,
    prompt: "Line 1\nLine 2",
  });

  expect(parseLaunchRequest("---\nproject: erp-dev\n---\nImplement auth")).toEqual({
    kind: "launch",
    project: "erp-dev",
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
  expect(resolveProject(projects, "p-erp")).toEqual({ ok: true, project: projects[1]! });
  expect(resolveProject(projects, "BUILD-MY-AGENT")).toEqual({ ok: true, project: projects[0]! });
  expect(resolveProject(projects, "/work/build-my-agent/projects/agent-message")).toEqual({
    ok: true,
    project: projects[0]!,
  });
  // Tie-break equal folder length by fewer folders (erp-dev over multi-folder amazon-automation).
  expect(resolveProject(projects, undefined, "/work/erp-dev/src")).toEqual({ ok: true, project: projects[1]! });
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

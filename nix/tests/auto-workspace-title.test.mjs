import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const root = process.env.PASEO_INSTALL;
if (!root) throw new Error("Set PASEO_INSTALL to the compiled Paseo tree");
const load = (path) => import(pathToFileURL(join(root, path)));
const { WorkspaceAutoName } = await load("packages/server/dist/server/server/workspace-auto-name.js");

function harness({ autoTitle = true, messageCount = 1, result = { action: "rename", title: "New title" } } = {}) {
  let workspace = {
    workspaceId: "workspace",
    cwd: "/workspace",
    title: "Old title",
    autoTitle,
    autoTitleMessageCount: messageCount,
  };
  const userTimeline = Array.from({ length: 11 }, (_, i) => ({
    type: "user_message",
    text: `request ${i + 1}`,
  }));
  let generationCalls = 0;
  const updates = [];
  const service = new WorkspaceAutoName({
    agentManager: { getTimeline: async () => userTimeline, getAgent: () => null },
    workspaceRegistry: {
      get: async () => workspace,
      update: async (_id, updater) => {
        workspace = updater(workspace);
        return workspace;
      },
    },
    workspaceGitService: {},
    projectConfigStore: {},
    providerSnapshotManager: {},
    readDaemonConfig: () => ({}),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async (id) => updates.push(id),
    logger: { debug() {}, warn() {} },
    generateTitleDecision: async () => {
      generationCalls += 1;
      return result;
    },
  });
  return {
    service,
    updates,
    get workspace() { return workspace; },
    get generationCalls() { return generationCalls; },
  };
}

const evaluate = async (h) => {
  h.service.scheduleForIdle({ agentId: "agent", workspaceId: "workspace", cwd: "/workspace" });
  await new Promise((resolve) => setTimeout(resolve, 30));
};

test("renames an automatic title after ten new user messages", async () => {
  const h = harness();
  await evaluate(h);
  assert.equal(h.workspace.title, "New title");
  assert.equal(h.workspace.autoTitleMessageCount, 11);
  assert.deepEqual(h.updates, ["workspace"]);
});

test("does nothing before ten new user messages", async () => {
  const h = harness({ messageCount: 2 });
  await evaluate(h);
  assert.equal(h.generationCalls, 0);
  assert.equal(h.workspace.title, "Old title");
});

test("never changes a manually set title", async () => {
  const h = harness({ autoTitle: false });
  await evaluate(h);
  assert.equal(h.generationCalls, 0);
  assert.equal(h.workspace.title, "Old title");
});

test("keep preserves the title and resets the cadence", async () => {
  const h = harness({ result: { action: "keep" } });
  await evaluate(h);
  assert.equal(h.workspace.title, "Old title");
  assert.equal(h.workspace.autoTitleMessageCount, 11);
  assert.deepEqual(h.updates, []);
});

test("generator failure leaves the title and cadence unchanged", async () => {
  const h = harness({ result: null });
  await evaluate(h);
  assert.equal(h.workspace.title, "Old title");
  assert.equal(h.workspace.autoTitleMessageCount, 11);
});

test("records from before the marker existed are treated as automatic titles", async () => {
  const { createPersistedWorkspaceRecord } = await load(
    "packages/server/dist/server/server/workspace-registry.js",
  );
  const now = new Date().toISOString();
  const record = createPersistedWorkspaceRecord({
    workspaceId: "legacy",
    projectId: null,
    cwd: "/workspace",
    kind: "directory",
    displayName: "Read agent extensions handoff document",
    title: "Read agent extensions handoff document",
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(record.autoTitle, true);
  assert.equal(record.titleManuallySet, false);
  assert.equal(record.autoTitleMessageCount, 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const root = process.env.PASEO_INSTALL;
if (!root) throw new Error("Set PASEO_INSTALL to the compiled Paseo tree");
const load = (path) => import(pathToFileURL(join(root, path)));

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

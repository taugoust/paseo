import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
const root = path.join(process.env.PASEO_INSTALL, "packages/server/dist/server/server");
const { isManagedPiChild } = await import(
  pathToFileURL(path.join(root, "pi-child-notifications.js"))
);

async function fixture(t, patch = {}) {
  const home = await fs.mkdtemp(path.join(tmpdir(), "paseo-notification-test-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  });
  const sessionFile = path.join(home, "session.jsonl");
  const agent = {
    id: "agent-child",
    provider: "pi",
    workspaceId: "workspace",
    pendingPermissions: new Map(),
    persistence: { nativeHandle: sessionFile },
    labels: {},
  };
  const record = {
    schemaVersion: 2,
    agentId: agent.id,
    sessionFile,
    managed: true,
    runtimeId: "runtime",
    childId: "child",
    parentSessionId: "parent-session",
    ...patch,
  };
  const directory = path.join(home, ".pi/paseo-bridge/runtimes");
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(
    directory,
    createHash("sha256").update(sessionFile).digest("hex") + ".json",
  );
  await fs.writeFile(file, JSON.stringify(record));
  return { agent, file };
}
for (const patch of [
  { agentId: "other" },
  { sessionFile: "/other/session" },
  { managed: false },
  { parentSessionId: null },
  { runtimeId: "" },
  { childId: null },
  { schemaVersion: 1 },
]) {
  test(`unproven identity does not mute: ${JSON.stringify(patch)}`, async (t) => {
    const { agent } = await fixture(t, patch);
    assert.equal(await isManagedPiChild(agent), false);
  });
}
test("missing/corrupt record and other providers do not mute; no cwd/title heuristic", async (t) => {
  const { agent, file } = await fixture(t);
  assert.equal(await isManagedPiChild({ ...agent, provider: "claude" }), false);
  assert.equal(await isManagedPiChild({ ...agent, persistence: null }), false);
  await fs.writeFile(file, "{");
  assert.equal(await isManagedPiChild(agent), false);
  await fs.unlink(file);
  assert.equal(await isManagedPiChild({ ...agent, title: "subagent-child", cwd: "/same" }), false);
});

test("native child classification requires Pi and complete exact runtime identity", async (t) => {
  const { agent } = await fixture(t);
  assert.equal(await isManagedPiChild(agent), true);
  assert.equal(await isManagedPiChild({ ...agent, provider: "pi-native" }), false);
  assert.equal(
    await isManagedPiChild({ ...agent, persistence: { nativeHandle: "relative/session" } }),
    false,
  );
});

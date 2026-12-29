import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("archive awaits vetoes before changing live or stored agents and publishes after hooks once", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-archive-hooks-"));
  let entered = Promise.withResolvers<ServerResponse>();
  let allowArchive = false;
  const gate = createServer((_request, response) => {
    if (allowArchive) response.end();
    else entered.resolve(response);
  });
  await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
  const address = gate.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP hook gate");
  const daemon = await createTestPaseoDaemon({ daemonVersion: "0.14.0-beta.1" });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.14.0-beta.1",
  });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "lifecycle-logger", requirements: { paseo: ">=0.14.0-beta.1" } }),
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `export default function contribute(server) {
      server.addHook("agent.archive.before", async ({ agent }) => {
        const response = await fetch("http://127.0.0.1:${address.port}/" + agent.id);
        if (!response.ok) throw new Error("Managed worker refuses archive");
      });
      for (const hook of ["agent.close.after", "agent.archive.after"]) {
        server.addHook(hook, async (data) => console.log(JSON.stringify({ hook, data })));
      }
      return () => {};
    }`,
    );
    await client.installDirectoryPlugin(directory);
    const created = await client.createWorkspace({
      source: { kind: "directory", path: directory },
    });
    expect(created.error).toBeNull();
    const workspace = created.workspace!;
    const live = await client.createAgent({
      provider: "claude",
      cwd: directory,
      workspaceId: workspace.id,
    });
    const closed = await client.createAgent({
      provider: "claude",
      cwd: directory,
      workspaceId: workspace.id,
    });
    await daemon.daemon.agentManager.closeAgent(closed.id);
    await daemon.daemon.agentManager.closeAgent(closed.id);
    expect(daemon.daemon.agentManager.getAgent(closed.id)).toBeNull();
    await client.sendMessage(live.id, "Run: rm -f permission.txt");
    await client.waitForAgentUpsert(live.id, (agent) => agent.pendingPermissions.length > 0);
    const agents = [live, closed];
    const sessions = agents.map((agent) => daemon.daemon.agentManager.getAgent(agent.id)?.session);
    const statuses = await Promise.all(
      agents.map(async (agent) => (await client.fetchAgent(agent.id))!.agent.status),
    );
    expect(statuses[0]).toBe("running");
    const expectUnarchived = async () => {
      for (const [index, agent] of agents.entries()) {
        const fetched = (await client.fetchAgent(agent.id))!.agent;
        expect(fetched.archivedAt).toBeNull();
        expect(fetched.status).toBe(statuses[index]);
        expect(daemon.daemon.agentManager.getAgent(agent.id)?.session).toBe(sessions[index]);
      }
    };
    const nextHook = async () => {
      const response = await entered.promise;
      entered = Promise.withResolvers<ServerResponse>();
      return response;
    };
    const refusal = "Managed worker refuses archive";
    for (const archive of [
      () => expect(client.archiveAgent(live.id)).rejects.toThrow(refusal),
      () => expect(client.archiveAgent(closed.id)).rejects.toThrow(refusal),
    ]) {
      const refused = archive();
      const response = await nextHook();
      await expectUnarchived();
      response.writeHead(409).end();
      await refused;
      await expectUnarchived();
    }
    const terminal = await client.createTerminal(directory, "kept", undefined, {
      workspaceId: workspace.id,
    });
    const refused = client.archiveWorkspace(workspace.id, undefined, { force: true });
    const first = await nextHook();
    const late = await client.createAgent({
      provider: "claude",
      cwd: directory,
      workspaceId: workspace.id,
    });
    first.end();
    (await nextHook()).end();
    const lateHook = await nextHook();
    expect(lateHook.req.url).toBe(`/${late.id}`);
    const later = await client.createAgent({
      provider: "claude",
      cwd: directory,
      workspaceId: workspace.id,
    });
    lateHook.end();
    expect((await refused).error).toContain(`Agent ${later.id} was created during`);
    await expectUnarchived();
    for (const agent of [late, later]) {
      expect((await client.fetchAgent(agent.id))!.agent.archivedAt).toBeNull();
      expect(daemon.daemon.agentManager.getAgent(agent.id)).not.toBeNull();
    }
    await access(directory);
    const terminals = await client.listTerminals(directory, undefined, {
      workspaceId: workspace.id,
    });
    expect(terminals.terminals.map((entry) => entry.id)).toContain(terminal.terminal!.id);
    expect((await client.fetchWorkspaces()).entries.map((entry) => entry.id)).toContain(
      workspace.id,
    );
    allowArchive = true;
    await client.archiveAgent(live.id);
    await client.archiveWorkspace(workspace.id);
    for (const hook of ["agent.close.after", "agent.archive.after"]) {
      await expect
        .poll(async () => {
          const logs = await client.getPluginLogs("lifecycle-logger");
          return logs
            .filter((entry) => entry.message.startsWith(`{"hook":"${hook}"`))
            .map((entry) => JSON.parse(entry.message).data.agent.id)
            .sort();
        })
        .toEqual([live.id, closed.id, late.id, later.id].sort());
    }
  } finally {
    gate.closeAllConnections();
    await new Promise<void>((resolve) => gate.close(() => resolve()));
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test("daemon shutdown lets agent close hooks finish before stopping plugins", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-close-hook-shutdown-"));
  const daemon = await createTestPaseoDaemon({ daemonVersion: "0.14.0-beta.1" });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.14.0-beta.1",
  });
  const completedFile = path.join(directory, "closed.txt");
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "close-hook-shutdown", requirements: { paseo: ">=0.14.0-beta.1" } }),
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
export default function contribute(server) {
  server.addHook("agent.close.after", async (event, context) => {
    await setTimeout(200, undefined, { signal: context.signal });
    await writeFile(${JSON.stringify(completedFile)}, event.agent.id);
  });
  return () => {};
}`,
    );
    await client.connect();
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    const agent = await client.createAgent({ provider: "claude", cwd: directory });
    await daemon.close();
    expect(await readFile(completedFile, "utf8")).toBe(agent.id);
  } finally {
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

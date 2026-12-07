import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Require the built production store: this regression must never silently skip.
const modulePath = process.env.PASEO_SUBAGENT_STORE_MODULE;
assert(
  modulePath,
  "PASEO_SUBAGENT_STORE_MODULE must point to the built provider-subagents/store.js",
);
const { ProviderSubagentStore } = await import(pathToFileURL(modulePath).href);
const { AgentTimeline } = await import(
  new URL("../timeline/index.js", pathToFileURL(modulePath)).href
);

const { createPiExtensionHost } = await import(
  new URL("../providers/pi/extensions/index.js", pathToFileURL(modulePath)).href
);

// Sanitized argument shapes from Adelaide's retained coordinator history.
const launches = [
  {
    agent: "worker",
    background: true,
    cwd: "/workspace",
    displayName: "Diagnose",
    model: "model",
    task: "Read-only diagnosis",
  },
  {
    agent: "worker",
    background: true,
    cwd: "/workspace",
    displayName: "Implement",
    task: "Implement change",
  },
  {
    agent: "reviewer",
    background: true,
    cwd: "/workspace",
    displayName: "Review",
    task: "Review change",
    worktree: false,
  },
  {
    agent: "worker",
    background: true,
    cwd: "/workspace",
    displayName: "Verify",
    task: "Verify lifecycle",
    acceptance: ["Tests pass"],
    worktree: { changes: "include" },
  },
  { background: true, tasks: [{ agent: "worker", task: "Inspect" }] },
  { background: true, chain: [{ agent: "worker", task: "Inspect" }] },
];

test("historical harness launches hide before results and after replay", async () => {
  const host = createPiExtensionHost();
  for (const args of launches) {
    const mapped = host.mapToolCall({
      callId: "launch",
      toolName: "subagent",
      args,
      result: null,
      status: "running",
    });
    assert.deepEqual(mapped?.subagents, [{ type: "hide", id: "launch" }]);
  }
  const mapped = host.mapToolCall({
    callId: "old-result",
    toolName: "subagent",
    args: {},
    result: { details: { background_subagent: true, operation: "start" } },
    status: "completed",
  });
  assert.deepEqual(mapped?.subagents, [{ type: "hide", id: "old-result" }]);
  const thirdParty = host.mapToolCall({
    callId: "third-party",
    toolName: "subagent",
    args: { agent: "worker", task: "Inspect", async: true },
    result: null,
    status: "running",
  });
  assert.equal(thirdParty.subagents[0].type, "upsert");
});

test("kept Pi timelines persist only matched history hides and skip the next scan", async () => {
  const timeline = new AgentTimeline();
  const store = new ProviderSubagentStore(timeline);
  await store.apply("parent", "pi", { type: "upsert", id: "launch" });
  let scans = 0;
  async function* history() {
    scans++;
    yield {
      type: "timeline",
      provider: "pi",
      item: { type: "assistant_message", text: "Do not import" },
    };
    yield { type: "provider_subagent", provider: "pi", event: { type: "upsert", id: "unrelated" } };
    const host = createPiExtensionHost();
    const mapped = host.mapToolCall({
      callId: "launch",
      toolName: "subagent",
      args: launches[0],
      result: null,
      status: "failed",
    });
    for (const event of mapped.subagents)
      yield { type: "provider_subagent", provider: "pi", event };
  }
  const { AgentManager } = await import(
    new URL("../agent-manager.js", pathToFileURL(modulePath)).href
  );
  const manager = Object.create(AgentManager.prototype);
  manager.timeline = timeline;
  manager.providerSubagents = store;
  const published = [];
  manager.publishProviderSubagent = (event) => published.push(event);
  await timeline.create({ agentId: "parent" }, { timestamp: new Date().toISOString() });
  const before = await timeline.fetch({ agentId: "parent" });
  assert.deepEqual(
    await manager.initializeAgentTimelineForRegister({
      agentId: "parent",
      session: { provider: "pi", streamHistory: history },
      now: new Date(),
      inMemory: true,
    }),
    { kind: "kept" },
  );
  assert.deepEqual(await timeline.fetch({ agentId: "parent" }), before);
  // Clients that listed the parent before it loaded must drop the rows too.
  assert.ok(published.length > 0);
  assert.ok(published.every((event) => event.type === "remove" && event.parentAgentId === "parent"));
  const restarted = new ProviderSubagentStore(timeline);
  assert.deepEqual(await restarted.list("parent"), []);
  await restarted.reconcileHistoryHides("parent", history);
  assert.equal(scans, 1);
});

test("reconciliation preserves genuine third-party provider rows", async () => {
  const store = new ProviderSubagentStore(new AgentTimeline());
  await store.apply("parent", "pi", { type: "upsert", id: "third-party" });
  async function* history() {
    const host = createPiExtensionHost();
    const mapped = host.mapToolCall({
      callId: "third-party",
      toolName: "subagent",
      args: { agent: "worker", task: "Inspect", async: true },
      result: null,
      status: "running",
    });
    for (const event of mapped.subagents)
      yield { type: "provider_subagent", provider: "pi", event };
    yield { type: "provider_subagent", provider: "pi", event: { type: "hide", id: "unrelated" } };
  }
  await store.reconcileHistoryHides("parent", history);
  assert.deepEqual(
    (await store.list("parent")).map((child) => child.id),
    ["third-party"],
  );
});

test("parent deletion clears descriptorless hides and retained history only for that parent", async () => {
  const store = new ProviderSubagentStore(new AgentTimeline());
  const options = { direction: "tail", limit: 100 };
  for (const parent of ["parent", "parent-other"]) {
    for (const id of ["descriptorless", "described"]) {
      if (id === "described") await store.apply(parent, "pi", { type: "upsert", id, title: id });
      await store.apply(parent, "pi", {
        type: "timeline",
        id,
        item: { type: "assistant_message", text: "retained answer" },
      });
      const before = await store.fetchTimeline(parent, id, options);
      await store.apply(parent, "pi", { type: "hide", id });
      assert.deepEqual(await store.fetchTimeline(parent, id, options), before);
    }
  }
  await store.deleteParent("parent");
  for (const id of ["descriptorless", "described"]) {
    assert.doesNotMatch(
      JSON.stringify(await store.fetchTimeline("parent", id, options).catch(() => null)),
      /retained answer/,
    );
    assert.equal((await store.apply("parent", "pi", { type: "upsert", id })).type, "upsert");
    assert.match(
      JSON.stringify(await store.fetchTimeline("parent-other", id, options)),
      /retained answer/,
    );
    assert.equal((await store.apply("parent-other", "pi", { type: "upsert", id })).type, "remove");
  }
  assert.equal((await store.list("parent")).length, 2);
  assert.deepEqual(await store.list("parent-other"), []);
});

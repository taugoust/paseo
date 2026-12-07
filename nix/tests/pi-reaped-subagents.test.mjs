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

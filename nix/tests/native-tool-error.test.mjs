import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
if (!process.argv[2]) throw new Error("Expected compiled production native-tool-error.js");
const { nativeToolErrorText } = await import(pathToFileURL(process.argv[2]).href);
const combined = "ordinary stdout\nactual diagnostic stderr\n";
const job = (streams, extra = {}) => ({
  content: [{ type: "text", text: combined }],
  isError: true,
  details: {
    action: "wait",
    job_id: `job-${"a".repeat(24)}`,
    status: "failed",
    exit_code: 1,
    streams,
    ...extra,
  },
});

test("failed jobs show captured stderr rather than duplicate combined output, live/history helper leaves result intact", () => {
  const result = job({
    available: true,
    stdout: "ordinary stdout\n",
    stderr: "actual diagnostic stderr\n",
  });
  const before = structuredClone(result);
  assert.equal(nativeToolErrorText(result, "background_job"), "actual diagnostic stderr");
  assert.deepEqual(result, before);
});

test("other tool failures keep their literal diagnostic and do not interpret job-shaped payloads", () => {
  assert.equal(
    nativeToolErrorText(job({ available: true, stderr: "stderr only" }), "another_tool"),
    combined,
  );
  assert.equal(nativeToolErrorText("permission denied", "background_job"), "permission denied");
});

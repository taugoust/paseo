import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const source = process.env.PASEO_LICENSE_SOURCE;
if (!source) throw new Error("PASEO_LICENSE_SOURCE is required");
const script = fileURLToPath(new URL("../copy-highlight-licenses.mjs", import.meta.url));

test("copies licenses from installed highlight packages and vendored grammars", () => {
  const destination = mkdtempSync(path.join(tmpdir(), "paseo-highlight-licenses-"));
  try {
    const result = spawnSync(process.execPath, [script, source, destination], { encoding: "utf8" });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    for (const [output, input] of [
      ["ASTRO-MIT.txt", "astro"],
      ["HCL-MIT.txt", "hcl"],
    ]) {
      const license = `packages/app/src/file-panels/source/editor/language/grammars/${input}/LICENSE`;
      assert.deepEqual(
        readFileSync(path.join(destination, output)),
        readFileSync(path.join(source, license)),
      );
    }
    const inventory = JSON.parse(readFileSync(path.join(destination, "licenses.json"), "utf8"));
    assert.deepEqual(
      inventory.packages.map(({ name }) => name),
      ["@getpaseo/highlight", "@pierre/highlights"],
    );
    assert.deepEqual(
      inventory.vendoredLicenses.map(({ name }) => name),
      ["astro", "hcl"],
    );
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

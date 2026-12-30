import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../copy-highlight-licenses.mjs", import.meta.url));

function write(root, relativePath, contents) {
  const file = path.join(root, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}

function runInventory(source, destination) {
  return spawnSync(process.execPath, [script, source, destination], { encoding: "utf8" });
}

test("copies highlight dependency and vendored grammar license texts from an isolated tree", () => {
  const source = mkdtempSync(path.join(tmpdir(), "paseo-highlight-licenses-source-"));
  const destination = mkdtempSync(path.join(tmpdir(), "paseo-highlight-licenses-output-"));
  try {
    write(source, "LICENSE", "Paseo Apache license text\n");
    write(
      source,
      "node_modules/@getpaseo/highlight/package.json",
      JSON.stringify({
        name: "@getpaseo/highlight",
        version: "0.23.2",
        license: "Apache-2.0",
        dependencies: { "@pierre/highlights": "0.7.0" },
      }),
    );
    write(source, "node_modules/@getpaseo/highlight/LICENSE", "Highlight Apache license text\n");
    write(
      source,
      "node_modules/@pierre/highlights/package.json",
      JSON.stringify({ name: "@pierre/highlights", version: "0.7.0", license: "Apache-2.0" }),
    );
    write(source, "node_modules/@pierre/highlights/LICENSE", "Pierre Apache license text\n");
    write(
      source,
      "packages/app/src/file-panels/source/editor/language/grammars/astro/LICENSE",
      "Astro parser MIT license text\n",
    );
    write(
      source,
      "packages/app/src/file-panels/source/editor/language/grammars/hcl/LICENSE",
      "HCL parser MIT license text\n",
    );

    const result = runInventory(source, destination);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(
      readFileSync(path.join(destination, "PASEO-APACHE-2.0.txt"), "utf8"),
      "Paseo Apache license text\n",
    );
    assert.equal(
      readFileSync(path.join(destination, "ASTRO-MIT.txt"), "utf8"),
      "Astro parser MIT license text\n",
    );
    assert.equal(
      readFileSync(path.join(destination, "HCL-MIT.txt"), "utf8"),
      "HCL parser MIT license text\n",
    );
    assert.equal(
      readFileSync(path.join(destination, "@getpaseo__highlight@0.23.2", "LICENSE"), "utf8"),
      "Highlight Apache license text\n",
    );
    assert.equal(
      readFileSync(path.join(destination, "@pierre__highlights@0.7.0", "LICENSE"), "utf8"),
      "Pierre Apache license text\n",
    );
    const inventory = JSON.parse(readFileSync(path.join(destination, "licenses.json"), "utf8"));
    assert.deepEqual(
      inventory.vendoredLicenses.map(({ name }) => name),
      ["astro", "hcl"],
    );
  } finally {
    rmSync(source, { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  }
});

test(
  "copies licenses from the actually installed highlight packages and app grammars",
  { skip: !process.env.PASEO_LICENSE_SOURCE },
  () => {
    const destination = mkdtempSync(path.join(tmpdir(), "paseo-highlight-licenses-installed-"));
    try {
      const result = runInventory(process.env.PASEO_LICENSE_SOURCE, destination);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const inventory = JSON.parse(readFileSync(path.join(destination, "licenses.json"), "utf8"));
      assert.ok(inventory.packages.some(({ name }) => name === "@getpaseo/highlight"));
      assert.ok(inventory.packages.some(({ name }) => name === "@pierre/highlights"));
      for (const file of ["PASEO-APACHE-2.0.txt", "ASTRO-MIT.txt", "HCL-MIT.txt"]) {
        assert.ok(existsSync(path.join(destination, file)), `missing ${file}`);
      }
    } finally {
      rmSync(destination, { recursive: true, force: true });
    }
  },
);

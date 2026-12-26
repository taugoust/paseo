import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveInlinePathOpen, type InlinePathClient } from "./path-open";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";

const filesystemClient: Pick<InlinePathClient, "listDirectory"> = {
  async listDirectory(root, file) {
    const entries = await readdir(path.resolve(root, file), { withFileTypes: true });
    return {
      entries: entries.map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? "directory" : "file",
      })),
    };
  },
};

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("distinguishes dotted and extensionless folders from files using the filesystem", async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "folder-link-"));
  roots.push(workspaceRoot);
  await mkdir(path.join(workspaceRoot, "docs/guides"), { recursive: true });
  await mkdir(path.join(workspaceRoot, "docs/reports.v1"));
  await writeFile(path.join(workspaceRoot, "Makefile"), "all:\n");
  await writeFile(path.join(workspaceRoot, "README.md"), "# Readme\n");
  const client = filesystemClient;
  for (const file of ["docs/guides", "docs/reports.v1"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: "docs", workspaceRoot, client }),
    ).resolves.toEqual({ kind: "directory", directoryPath: file });
  }
  for (const file of ["Makefile", "README.md", "missing.md"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: ".", workspaceRoot, client }),
    ).resolves.toEqual({ kind: "file" });
  }
});

it("preserves explicit directory destinations and file line references", async () => {
  const workspaceRoot = "/repo";
  await expect(
    resolveInlinePathOpen({ directory: "docs/guides", workspaceRoot, client: null }),
  ).resolves.toEqual({ kind: "directory", directoryPath: "docs/guides" });
  await expect(
    resolveInlinePathOpen({
      file: "docs/guides",
      directory: "docs",
      lineStart: 12,
      workspaceRoot,
      client: null,
    }),
  ).resolves.toEqual({ kind: "file" });
});

it("keeps unavailable probes and external paths on the existing file-open path", async () => {
  for (const file of ["Makefile", "/external/folder", "C:/external/folder"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: ".", workspaceRoot: "/repo", client: null }),
    ).resolves.toEqual({ kind: "file" });
  }
});

it("opens an existing absolute folder outside the workspace without a trailing slash", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "outside-folder-link-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "workspace");
  const folder = path.join(root, "reports").split(path.sep).join("/");
  const file = path.join(root, "notes.txt").split(path.sep).join("/");
  await mkdir(workspaceRoot);
  await mkdir(folder);
  await writeFile(file, "notes");

  const { classifyForResolution } = await import("./resolver");
  const { resolveInlinePathDestination } = await import("./path-open");
  const client = {
    listDirectory: (cwd: string, requestedPath: string) => {
      const absolute = path.resolve(cwd, requestedPath);
      if (path.relative(cwd, absolute).split(path.sep)[0] === "..") {
        throw new Error("Access outside of workspace is not allowed");
      }
      return filesystemClient.listDirectory(cwd, requestedPath);
    },
    getDirectorySuggestions: async () => ({ entries: [], error: null }),
  };
  const destination = async (href: string) => {
    const resolution = classifyForResolution({ href, text: "Open path" }, { workspaceRoot });
    if (resolution.kind !== "resolved" || resolution.value.kind !== "file") {
      throw new Error("Expected an explicit path link");
    }
    return resolveInlinePathDestination({ target: resolution.value.target, workspaceRoot, client });
  };

  await expect(destination(file)).resolves.toMatchObject({
    kind: "file",
    location: { path: file },
  });
  await expect(destination(folder + "/")).resolves.toEqual({
    kind: "outsideDirectory",
    path: folder,
  });
  await expect(destination(folder)).resolves.toEqual({ kind: "outsideDirectory", path: folder });
});

it("opens an absolute agent link when the file pane uses a different workspace root", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const { classifyForResolution } = await import("./resolver");
  const paneRoot = await mkdtemp(path.join(tmpdir(), "agent-file-link-"));
  roots.push(paneRoot);
  const workspaceRoot = path.join(paneRoot, "research/qshell-project");
  const fileDirectory = path.join(workspaceRoot, "paper/reviews/asplos-27");
  await mkdir(fileDirectory, { recursive: true });
  const filePath = path.join(fileDirectory, "revision-plan.md").split(path.sep).join("/");
  await writeFile(filePath, "# Revision plan\n");
  const resolution = classifyForResolution({ href: filePath }, { workspaceRoot });
  if (resolution.kind !== "resolved" || resolution.value.kind !== "file") {
    throw new Error("Expected an absolute file link");
  }
  const directoryRequests: string[] = [];
  const opened: string[] = [];
  const reads: Promise<string>[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot,
    preserveResolvedFilePath: true,
    client: {
      listDirectory: async (cwd, requestedPath) => {
        directoryRequests.push(path.resolve(cwd, requestedPath));
        return filesystemClient.listDirectory(cwd, requestedPath);
      },
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
      const target = resolveFilePreviewReadTarget({ path: location.path, workspaceRoot: paneRoot });
      if (!target) throw new Error("Expected a file preview read target");
      reads.push(readFile(path.resolve(target.cwd, target.path), "utf8"));
    },
    openDirectory: (directory) => opened.push(directory),
    openOutsideDirectory: (directory) => opened.push(directory),
  });

  await opener.open(resolution.value.target, "preferred");

  expect(opened).toEqual([filePath]);
  expect(await Promise.all(reads)).toEqual(["# Revision plan\n"]);
  expect(directoryRequests).toEqual([fileDirectory]);
});

it("ignores an older probe after a newer file link opens", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  let rejectProbe!: (error: Error) => void;
  const pendingProbe = new Promise<never>((_, reject) => {
    rejectProbe = reject;
  });
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client: {
      listDirectory: () => pendingProbe,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const first = opener.open({ raw: "./first.md", path: "/repo/first.md" }, "preferred");
  await opener.open({ raw: "./second.md:2", path: "/repo/second.md", lineStart: 2 }, "preferred");
  rejectProbe(new Error("Not a directory"));
  await first;
  expect(opened).toEqual(["second.md"]);
});

it("ignores a pending probe when its view is left", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  let resolveProbe!: (value: Awaited<ReturnType<InlinePathClient["listDirectory"]>>) => void;
  const pendingProbe = new Promise<Awaited<ReturnType<InlinePathClient["listDirectory"]>>>(
    (resolve) => {
      resolveProbe = resolve;
    },
  );
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client: {
      listDirectory: () => pendingProbe,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const pending = opener.open({ raw: "./docs", path: "/repo/docs" }, "preferred");
  opener.cancel();
  resolveProbe({ entries: [{ name: "docs", kind: "directory" }] });
  await pending;
  expect(opened).toEqual([]);
});

it("sends folders outside the workspace away from the workspace Files panel", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const workspaceFolders: string[] = [];
  const outsideFolders: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/Users/me/repo",
    client: null,
    openFile: () => {},
    openDirectory: (directory) => {
      workspaceFolders.push(directory);
    },
    openOutsideDirectory: (directory) => {
      outsideFolders.push(directory);
    },
  });
  for (const raw of ["~/Downloads/contracts/", "/tmp/reports/", "/Users/me/repo/docs/"]) {
    await opener.open({ raw, path: raw }, "preferred");
  }
  expect(outsideFolders).toEqual(["~/Downloads/contracts", "/tmp/reports"]);
  expect(workspaceFolders).toEqual(["docs"]);
});

it("keeps a later selection when an earlier nested-file lookup finishes last", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const lookup = Promise.withResolvers<{
    entries: Array<{ path: string; kind: "file" }>;
    error: null;
  }>();
  const queries: string[] = [];
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    resolveRelativeFiles: true,
    client: {
      listDirectory: async () => {
        throw new Error("Not a directory");
      },
      getDirectorySuggestions: async ({ query }: { query: string }) => {
        queries.push(query);
        return lookup.promise;
      },
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const earlier = opener.open(
    { raw: "schema/x.md:2", path: "/repo/schema/x.md", lineStart: 2 },
    "side",
  );
  await Promise.resolve();
  expect(queries).toEqual(["schema/x.md"]);
  await opener.open({ raw: "./guide.md:2", path: "/repo/guide.md", lineStart: 2 }, "side");
  lookup.resolve({ entries: [{ path: "repo-a/schema/x.md", kind: "file" }], error: null });
  await earlier;
  expect(opened).toEqual(["guide.md"]);
});

it("keeps resolved file paths and independent terminal clicks until cancellation", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const probe = Promise.withResolvers<never>();
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    preserveResolvedFilePath: true,
    pendingOpens: "all",
    client: {
      listDirectory: () => probe.promise,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => opened.push(location.path),
    openDirectory: (directory) => opened.push(directory),
    openOutsideDirectory: (directory) => opened.push(directory),
  });
  const first = opener.open({ raw: "a.ts", path: "/repo/a.ts" }, "side");
  await opener.open({ raw: "b.ts:42", path: "/repo/b.ts", lineStart: 42 }, "side");
  probe.reject(new Error("Not a directory"));
  await first;
  expect(opened).toEqual(["/repo/b.ts", "/repo/a.ts"]);

  const last = opener.open({ raw: "c.ts", path: "/repo/c.ts" }, "side");
  opener.cancel();
  await last;
  expect(opened).toHaveLength(2);
});

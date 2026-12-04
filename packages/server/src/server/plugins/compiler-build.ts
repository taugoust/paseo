import { stat } from "node:fs/promises";
import { readPluginManifest } from "./manifest.js";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { createPluginImportReader, type PluginImportKind } from "./compiler-imports.js";
import type { Metafile, OnResolveResult, Plugin } from "esbuild";
import {
  isPluginClientOnlySdkSpecifier,
  isPluginServerOnlySdkSpecifier,
  PLUGIN_SDK_SPECIFIERS,
} from "./plugin-sdk-specifiers.js";

import { loadEsbuild, SERVER_HOST_MODULES } from "./compiler-esbuild.js";

const nodeRequire = createRequire(import.meta.url);
// Pinned libraries are bundled, never supplied by an installed client host.
const BUNDLED_SHARED_MODULES: readonly string[] = [
  "@getpaseo/highlight",
  "@getpaseo/plugin/shared",
  "@getpaseo/protocol/generic-tool-presentation",
  "@getpaseo/protocol/paseo-tool-presentation/index",
  "@getpaseo/protocol/tool-call-display",
  "@getpaseo/server/pi-tool-presentation",
];
const PI_PRESENTATION_MODULE = "@getpaseo/server/pi-tool-presentation";
const PI_PRESENTATION_RUNTIME_IMPORTS = new Set([
  "zod",
  "@getpaseo/protocol/generic-tool-presentation",
  "@getpaseo/protocol/tool-name-normalization",
  "../tool-call-args.js",
]);

/** Fail closed if bundled presentation gains ambient I/O or dynamic loading. */
export function piPresentationPurityError(source: string): string | null {
  const ts = nodeRequire("typescript") as typeof import("typescript");
  const file = ts.createSourceFile("pi-tool-presentation.ts", source, ts.ScriptTarget.Latest, true);
  const forbidden = new Set([
    "process",
    "global",
    "globalThis",
    "require",
    "module",
    "exports",
    "Buffer",
    "fetch",
    "WebSocket",
    "XMLHttpRequest",
    "Deno",
    "Bun",
    "eval",
    "Function",
  ]);
  let error: string | null = null;
  function visit(node: import("typescript").Node): void {
    if (error) return;
    if (ts.isIdentifier(node) && forbidden.has(node.text))
      error = `Ambient I/O in bundled presentation: ${node.text}`;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      error = "Dynamic loading in bundled presentation";
    else ts.forEachChild(node, visit);
  }
  visit(file);
  return error;
}

type PluginBuildTarget = "client" | "server";

type PluginModuleLocation = PluginBuildTarget | "shared" | "invalid";

function directoryTarget(filePath: string, pluginDirectory: string): PluginModuleLocation | null {
  const relative = path.relative(pluginDirectory, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return "invalid";
  const segments = relative.split(path.sep);
  if (segments.includes("node_modules")) return null;
  if (segments[0] === "client") return "client";
  if (segments[0] === "server") return "server";
  if (segments[0] === "shared") return "shared";
  if (/^index\.client\.tsx?$/.test(relative)) return "client";
  if (/^index\.server\.tsx?$/.test(relative)) return "server";
  return "invalid";
}

function containsPath(directory: string, filePath: string): boolean {
  const relative = path.relative(directory, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// @types/node can declare builtins newer than the host Node (node:stream/iter on Node 24).
function isNodeSpecifier(specifier: string): boolean {
  return isBuiltin(specifier) || specifier.startsWith("node:") || specifier === "@types/node";
}

function declaredPackage(input: {
  specifier: string;
  kind: PluginImportKind;
  typeOnly: boolean;
}): string {
  const { specifier, kind, typeOnly } = input;
  if (kind === "type-reference") return `@types/${specifier.replace(/^@/, "").replace("/", "__")}`;
  // Declarations load Node's ambient types with `import "node"`.
  if (typeOnly && specifier === "node") return "@types/node";
  return specifier;
}

function dependencyName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}

function findDependencyRoot(
  resolvedPath: string,
  specifier: string,
  pluginDirectory: string,
): string | null {
  const expectedName = dependencyName(specifier);
  const ambientName = `@types/${expectedName.replace(/^@/, "").replace("/", "__")}`;
  let directory = path.dirname(resolvedPath);
  for (;;) {
    const manifestPath = path.join(directory, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
      if (manifest.name === expectedName || manifest.name === ambientName) {
        if (containsPath(pluginDirectory, directory) || containsPath(directory, pluginDirectory)) {
          return null;
        }
        return directory;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function findLinkedDependencyRoot(
  importer: string,
  specifier: string,
  pluginDirectory: string,
): string | null {
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) return null;
  const expectedName = dependencyName(specifier);
  for (let directory = path.dirname(importer); ; directory = path.dirname(directory)) {
    const packageRoot = path.join(directory, "node_modules", ...expectedName.split("/"));
    const manifestPath = path.join(packageRoot, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
      if (manifest.name === expectedName) {
        const root = realpathSync.native(packageRoot);
        if (containsPath(pluginDirectory, root) || containsPath(root, pluginDirectory)) return null;
        return root;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
  }
}

function moduleBoundaryError(
  moduleLocation: PluginModuleLocation | null,
  target: PluginBuildTarget | "shared",
  filePath: string,
): OnResolveResult | null {
  if (moduleLocation === "invalid") {
    return {
      errors: [{ text: `Plugin modules belong in client/, server/, or shared/: ${filePath}` }],
    };
  }
  if (moduleLocation === null || moduleLocation === "shared" || moduleLocation === target) {
    return null;
  }
  return {
    errors: [
      {
        text: `${moduleLocation}-only module cannot be imported into the plugin ${target} bundle: ${filePath}`,
      },
    ],
  };
}

function lexicalBoundaryError(
  specifier: string,
  resolveDirectory: string,
  pluginDirectory: string,
  target: PluginBuildTarget | "shared",
): OnResolveResult | null {
  if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) return null;
  const lexicalPath = path.resolve(resolveDirectory, specifier);
  if (containsPath(pluginDirectory, lexicalPath)) {
    return moduleBoundaryError(directoryTarget(lexicalPath, pluginDirectory), target, lexicalPath);
  }
  // Normalize only a containing root alias. Resolving the whole import would erase
  // an authored server/ or client/ location when the final file is a symlink.
  for (let ancestor = path.dirname(lexicalPath); ; ancestor = path.dirname(ancestor)) {
    if (existsSync(ancestor) && realpathSync.native(ancestor) === pluginDirectory) {
      const ownedPath = path.join(pluginDirectory, path.relative(ancestor, lexicalPath));
      return moduleBoundaryError(directoryTarget(ownedPath, pluginDirectory), target, lexicalPath);
    }
    if (path.dirname(ancestor) === ancestor) return null;
  }
}

export function createRuntimeBoundaryPlugin(
  target: PluginBuildTarget,
  pluginDirectory: string,
): Plugin {
  const linkedDependencyRoots = new Set<string>();
  const pinned = (specifier: string) => realpathSync.native(nodeRequire.resolve(specifier));
  const paseoIndex = pinned("@getpaseo/protocol/paseo-tool-presentation/index");
  const piPresentation = pinned(PI_PRESENTATION_MODULE);
  const pureRuntimeContracts = new Map<string, ReadonlySet<string>>([
    [
      piPresentation,
      new Set([
        "./tool-call-mapper.js",
        "./native-tool-error.js",
        "./extensions/pi-subagents/presentation.js",
      ]),
    ],
    [
      realpathSync.native(
        path.join(path.dirname(piPresentation), "extensions/pi-subagents/presentation.js"),
      ),
      new Set(["zod", "../../tool-call-mapper.js"]),
    ],
    [
      realpathSync.native(path.join(path.dirname(piPresentation), "tool-call-mapper.js")),
      PI_PRESENTATION_RUNTIME_IMPORTS,
    ],
    [
      realpathSync.native(path.join(path.dirname(piPresentation), "../tool-call-args.js")),
      new Set<string>(),
    ],
    [
      realpathSync.native(path.join(path.dirname(piPresentation), "native-tool-error.js")),
      new Set(["@getpaseo/protocol/tool-call-display"]),
    ],
    [
      pinned("@getpaseo/protocol/generic-tool-presentation"),
      new Set(["./subagent-task-summary.js"]),
    ],
    [path.resolve(path.dirname(paseoIndex), "../subagent-task-summary.js"), new Set<string>()],
    [
      pinned("@getpaseo/protocol/tool-call-display"),
      new Set([
        "./paseo-tool-presentation/index.js",
        "./path-utils.js",
        "./generic-tool-presentation.js",
      ]),
    ],
    [
      paseoIndex,
      new Set([
        "../tool-name-normalization.js",
        "./catalog.js",
        "./summary-text.js",
        "./agent-message.js",
        "./detail-sections.js",
      ]),
    ],
    [
      realpathSync.native(path.join(path.dirname(paseoIndex), "agent-message.js")),
      new Set(["./summary-text.js"]),
    ],
    [
      realpathSync.native(path.join(path.dirname(paseoIndex), "detail-sections.js")),
      new Set(["../tool-name-normalization.js", "../generic-tool-presentation.js", "./catalog.js"]),
    ],
    ...["catalog.js", "summary-text.js", "../tool-name-normalization.js", "../path-utils.js"].map(
      (file): [string, ReadonlySet<string>] => [
        realpathSync.native(path.join(path.dirname(paseoIndex), file)),
        new Set<string>(),
      ],
    ),
  ]);
  return {
    name: `paseo-plugin-${target}-runtime-boundary`,
    setup(buildContext) {
      const checked = new Set<string>();
      const loadedFiles = new Map<string, string>();
      const imports = createPluginImportReader(pluginDirectory);
      buildContext.initialOptions.metafile = true;
      function resolvedBoundaryError(
        resolvedFile: string,
        specifier: string,
        importer: string,
        owner: PluginBuildTarget | "shared",
      ) {
        const file = realpathSync.native(resolvedFile);
        const location = directoryTarget(file, pluginDirectory);
        if (location === "invalid") {
          if (
            [...linkedDependencyRoots].some(
              (root) => containsPath(root, importer) && containsPath(root, file),
            )
          )
            return null;
          if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) {
            const root = findDependencyRoot(file, specifier, pluginDirectory);
            if (root) {
              linkedDependencyRoots.add(root);
              return null;
            }
          }
        }
        return moduleBoundaryError(location, owner, file);
      }
      async function resolveImportFiles(
        file: string,
        specifier: string,
        kind: PluginImportKind,
        typeOnly: boolean,
      ): Promise<Set<string>> {
        const declarationImporter = BUNDLED_SHARED_MODULES.includes(specifier)
          ? nodeRequire.resolve(specifier)
          : file;
        const resolvedImport = imports.resolve(specifier, declarationImporter, kind);
        const dependencyFiles = new Set<string>();
        if (resolvedImport) dependencyFiles.add(resolvedImport);
        if (typeOnly && !resolvedImport) {
          throw new Error(`Could not resolve type dependency "${specifier}" imported by ${file}`);
        }
        // TypeScript source paths catch erased imports. The native esbuild graph supplies
        // runtime paths, including exports conditions and non-code assets, to onEnd.
        return dependencyFiles;
      }
      async function checkSourceImports(
        sourcePath: string,
        inheritedOwner: PluginBuildTarget | "shared",
      ): Promise<OnResolveResult | null> {
        const file = realpathSync.native(sourcePath);
        const owner =
          directoryTarget(file, pluginDirectory) === "shared" ? "shared" : inheritedOwner;
        const key = `${owner}:${file}`;
        if (checked.has(key) || !/\.[cm]?[jt]sx?$/.test(file)) return null;
        checked.add(key);
        return checkImports(file, owner, pureRuntimeContracts.get(file));
      }
      async function checkImports(
        file: string,
        owner: PluginBuildTarget | "shared",
        pureContract: ReadonlySet<string> | undefined,
      ): Promise<OnResolveResult | null> {
        const purityError = presentationSourceError(pureContract, file);
        if (purityError) return { errors: [{ text: purityError }] };
        for (const { specifier, kind, typeOnly } of imports.read(file)) {
          if (unreviewedPresentationImport(pureContract, specifier, typeOnly)) {
            return {
              errors: [
                { text: `Unreviewed bundled presentation runtime dependency: ${specifier}` },
              ],
            };
          }
          const packageSpecifier = declaredPackage({ specifier, kind, typeOnly });
          const error =
            runtimeSpecifierError(specifier, owner, file) ??
            runtimeSpecifierError(packageSpecifier, owner, file) ??
            lexicalBoundaryError(specifier, path.dirname(file), pluginDirectory, owner);
          if (error) return error;
          // Protocol types are shared host contracts, also exposed by the SDK's peer
          // dependency during development. Erased imports need no plugin-local install;
          // runtime imports still go through normal dependency resolution below.
          if (typeOnly && specifier.startsWith("@getpaseo/protocol/")) continue;
          // Host modules have separately enforced SDK boundaries and need no local installation.
          if (
            (PLUGIN_SDK_SPECIFIERS as readonly string[]).includes(specifier) ||
            /^(zod|react|react-native|@tanstack\/react-query)(\/|$)/.test(specifier) ||
            isNodeSpecifier(specifier) ||
            packageSpecifier === "@types/node"
          )
            continue;
          const dependencyFiles = await resolveImportFiles(file, specifier, kind, typeOnly);
          for (const dependencyFile of dependencyFiles) {
            const dependencyBoundaryError = resolvedBoundaryError(
              dependencyFile,
              specifier,
              file,
              owner,
            );
            if (dependencyBoundaryError) return dependencyBoundaryError;
            const dependencyError = await checkSourceImports(dependencyFile, owner);
            if (dependencyError) return dependencyError;
          }
        }
        return null;
      }
      buildContext.onLoad({ filter: /.*/ }, (args) => {
        if (args.namespace !== "file") return null;
        loadedFiles.set(path.resolve(args.path + args.suffix), realpathSync.native(args.path));
        return checkSourceImports(args.path, target);
      });
      // build.resolve creates a fresh resolver and directory cache on every call. Keep
      // esbuild's native graph walk and validate its canonical edges after bundling instead.
      buildContext.onEnd((result) => {
        if (result.errors.length || !result.metafile) return null;
        // Metafile paths are relative to esbuild's working directory, not the daemon's.
        const workingDirectory = buildContext.initialOptions.absWorkingDir ?? process.cwd();
        for (const [file, input] of Object.entries(result.metafile.inputs)) {
          const importer = loadedFiles.get(path.resolve(workingDirectory, file));
          if (!importer) continue;
          const owner = directoryTarget(importer, pluginDirectory) === "shared" ? "shared" : target;
          for (const dependency of input.imports) {
            if (dependency.external) continue;
            const resolvedFile = loadedFiles.get(path.resolve(workingDirectory, dependency.path));
            if (!resolvedFile) continue;
            const error = resolvedBoundaryError(
              resolvedFile,
              dependency.original ?? dependency.path,
              importer,
              owner,
            );
            if (error) return error;
          }
        }
        return null;
      });
      buildContext.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") return null;
        const importer =
          args.namespace === "file" ? realpathSync.native(args.importer) : args.importer;
        const resolveDir = args.namespace === "file" ? path.dirname(importer) : args.resolveDir;
        const owner = directoryTarget(importer, pluginDirectory) === "shared" ? "shared" : target;
        const specifierError = runtimeSpecifierError(args.path, owner, importer);
        if (specifierError) return specifierError;
        const lexicalError = lexicalBoundaryError(args.path, resolveDir, pluginDirectory, owner);
        if (lexicalError) return lexicalError;
        const dependencyRoot = findLinkedDependencyRoot(importer, args.path, pluginDirectory);
        if (dependencyRoot) linkedDependencyRoots.add(dependencyRoot);
        return null;
      });
    },
  };
}

function wrapCommonJsBundle(code: string): string {
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${code}\nreturn module.exports;\n})`;
}

function fixHermesInteropLoopBinding(code: string): string {
  // Hermes evaluates esbuild's CommonJS interop getters from a string with
  // the final loop binding, so every named import can resolve to the last export.
  // Bind each key in its own closure while keeping host module getters lazy so
  // enumerating a host namespace (such as react-native) never triggers unrelated getters.
  // esbuild renames the helper's bindings (from2, key2) when plugin code declares the same names.
  return code.replace(
    /get: \(\) => (from\d*)\[(key\d*)\]/g,
    (_match, from: string, key: string) => `get: ((k) => () => ${from}[k])(${key})`,
  );
}

function presentationSourceError(
  contract: ReadonlySet<string> | undefined,
  file: string,
): string | null {
  return contract ? piPresentationPurityError(readFileSync(file, "utf8")) : null;
}

function unreviewedPresentationImport(
  contract: ReadonlySet<string> | undefined,
  specifier: string,
  typeOnly: boolean,
): boolean {
  return !typeOnly && contract !== undefined && !contract.has(specifier);
}

async function minifyClientBundle(code: string): Promise<string> {
  const { transform } = loadEsbuild();
  // Minify after the loop-binding rewrite. Whitespace minify rewrites the getter
  // this replace matches, and identifier minify can delete the helper entirely.
  const result = await transform(code, {
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    target: "es2020",
    supported: { "async-await": false },
    charset: "ascii",
    legalComments: "inline",
  });
  return result.code;
}

function runtimeSpecifierError(
  specifier: string,
  target: PluginBuildTarget | "shared",
  importer: string,
): OnResolveResult | null {
  let kind: string | null = null;
  if (specifier === "@getpaseo/plugin/client/host") kind = "host-private";
  // esbuild aliases also match descendants; keep the approved public entry points exact.
  else if (BUNDLED_SHARED_MODULES.some((module) => specifier.startsWith(`${module}/`)))
    kind = specifier.startsWith("@getpaseo/plugin/") ? "Unknown SDK" : "Unknown bundled helper";
  else if (
    /^@(?:getpaseo|paseo)\/plugin(?:\/|$)/.test(specifier) &&
    !(PLUGIN_SDK_SPECIFIERS as readonly string[]).includes(specifier) &&
    !BUNDLED_SHARED_MODULES.includes(specifier)
  )
    kind = "Unknown SDK";
  else if (target !== "server" && isNodeSpecifier(specifier)) kind = "Node";
  else if (target !== "server" && isPluginServerOnlySdkSpecifier(specifier)) kind = "server-only";
  else if (
    target !== "server" &&
    /^@(?:getpaseo|paseo)\/server(?:\/|$)/.test(specifier) &&
    !BUNDLED_SHARED_MODULES.includes(specifier)
  )
    kind = "server-private";
  else if (
    target !== "client" &&
    (isPluginClientOnlySdkSpecifier(specifier) ||
      /^((?:@types\/)?react(?:-dom|-native)?|use-sync-external-store|@tanstack\/react-query)(\/|$)/.test(
        specifier,
      ))
  )
    kind = "client-only";
  return kind
    ? {
        errors: [
          {
            text: `${kind} module cannot be imported into the plugin ${target} bundle: ${specifier} imported by ${importer}`,
          },
        ],
      }
    : null;
}

function checkSharedDependencies(inputs: Metafile["inputs"], pluginDirectory: string): void {
  function inputLocation(file: string): PluginModuleLocation | null {
    const absolutePath = path.resolve(pluginDirectory, file);
    // Metafile keys must stay unchanged for graph traversal. Only filesystem
    // inputs have canonical paths; data URLs and external specifiers do not.
    return directoryTarget(
      existsSync(absolutePath) ? realpathSync.native(absolutePath) : absolutePath,
      pluginDirectory,
    );
  }
  const pending = Object.keys(inputs).filter((file) => inputLocation(file) === "shared");
  const visited = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const dependency of inputs[file]?.imports ?? []) {
      const location = dependency.external ? null : inputLocation(dependency.path);
      const error =
        runtimeSpecifierError(dependency.original ?? dependency.path, "shared", file) ??
        (dependency.external
          ? null
          : moduleBoundaryError(
              location === "invalid" ? null : location,
              "shared",
              dependency.path,
            ));
      if (error?.errors?.length) throw new Error(error.errors[0].text);
      if (!dependency.external) pending.push(dependency.path);
    }
  }
}

async function compileTarget(entryPath: string, target: PluginBuildTarget): Promise<string> {
  const { build } = loadEsbuild();
  // Use native canonical paths throughout: TypeScript expands Windows short names
  // when resolving type references, while the JS realpath implementation retains them.
  const pluginDirectory = realpathSync.native(path.dirname(entryPath));
  const result = await build({
    // Keep esbuild's resolver independent of the daemon's launch directory.
    absWorkingDir: pluginDirectory,
    entryPoints: [realpathSync.native(entryPath)],
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    // `import icon from "./icon.svg"` yields the markup for an inline `{ svg }` icon.
    loader: { ".svg": "text" },
    platform: target === "server" ? "node" : "neutral",
    target: target === "server" ? "node20" : "es2020",
    // The neutral platform reads no package.json entry fields, so packages without
    // `exports` would not resolve. Read the same fields as esbuild's browser platform
    // minus `browser`, since the bundle also runs in React Native.
    mainFields: target === "client" ? ["module", "main"] : undefined,
    // Bundle the approved pinned implementations so older client hosts need no new runtime module.
    alias: Object.fromEntries(
      BUNDLED_SHARED_MODULES.map((specifier) => [specifier, nodeRequire.resolve(specifier)]),
    ),
    // Metro lowers async syntax before Hermes sees app code. Plugin client bundles bypass Metro,
    // so apply the same compatibility transform before the app evaluates them from source.
    supported: target === "client" ? { "async-await": false } : undefined,
    external:
      target === "client"
        ? [
            ...PLUGIN_SDK_SPECIFIERS,
            "@tanstack/react-query",
            "react",
            "react/jsx-runtime",
            "react-native",
            "zod",
          ]
        : SERVER_HOST_MODULES,
    plugins: [createRuntimeBoundaryPlugin(target, pluginDirectory)],
    metafile: true,
    logLevel: "silent",
    treeShaking: true,
    write: false,
  });
  checkSharedDependencies(result.metafile.inputs, pluginDirectory);
  let output = result.outputFiles[0]?.text;
  if (!output) throw new Error(`Plugin ${target} compilation produced no output`);
  const hermesSafe = fixHermesInteropLoopBinding(output);
  let prepared = hermesSafe;
  if (target === "client") {
    const { transformSync } = nodeRequire("@babel/core");
    const classes = nodeRequire("@babel/plugin-transform-classes");
    const transformed = transformSync(hermesSafe, {
      babelrc: false,
      configFile: false,
      plugins: [classes],
      sourceType: "script",
    });
    if (!transformed?.code) throw new Error("Hermes class lowering produced no output");
    prepared = await minifyClientBundle(transformed.code);
  }
  return wrapCommonJsBundle(prepared);
}

export async function compilePlugin(entryPaths: {
  client: string | null;
  server: string | null;
}): Promise<{
  clientBundle: string | null;
  serverBundle: string | null;
}> {
  // Settle both targets before rethrowing so the compiler worker has no build
  // left in flight when it replies with an error and can stay warm for reuse.
  const [clientResult, serverResult] = await Promise.allSettled([
    entryPaths.client ? compileTarget(entryPaths.client, "client") : Promise.resolve(null),
    entryPaths.server ? compileTarget(entryPaths.server, "server") : Promise.resolve(null),
  ]);
  if (clientResult.status === "rejected") throw clientResult.reason;
  if (serverResult.status === "rejected") throw serverResult.reason;
  return { clientBundle: clientResult.value, serverBundle: serverResult.value };
}

const CLIENT_ENTRY_FILENAMES = ["index.client.ts", "index.client.tsx"] as const;
const SERVER_ENTRY_FILENAMES = ["index.server.ts", "index.server.tsx"] as const;
async function findEntry(directory: string, filenames: readonly string[]): Promise<string | null> {
  for (const filename of filenames) {
    const filePath = path.join(directory, filename);
    const info = await stat(filePath).catch(() => null);
    if (info?.isFile()) return filePath;
  }
  return null;
}

async function resolveEntryPaths(directory: string): Promise<{
  client: string | null;
  server: string | null;
}> {
  const [client, server] = await Promise.all([
    findEntry(directory, CLIENT_ENTRY_FILENAMES),
    findEntry(directory, SERVER_ENTRY_FILENAMES),
  ]);
  if (client || server) return { client, server };
  const legacyEntry = await findEntry(directory, ["index.ts", "index.tsx"]);
  if (legacyEntry) {
    throw new Error(
      "This plugin was made for an older version of Paseo and cannot run on Paseo v0.8. Ask its author to update it. Plugin authors can follow the migration guide: https://paseo.sh/docs/plugins/migration",
    );
  }
  throw new Error(
    `Plugin entry points are missing: expected ${CLIENT_ENTRY_FILENAMES.join(" or ")} and/or ${SERVER_ENTRY_FILENAMES.join(" or ")} in ${directory}`,
  );
}

export async function compileDirectoryPlugin(
  directory: string,
  version: string,
  builtinId?: string,
) {
  const manifest = await readPluginManifest(directory);
  if (builtinId !== undefined && manifest.id !== builtinId) {
    throw new Error(`Built-in plugin ${builtinId} has manifest ID ${manifest.id}`);
  }
  assertPluginCompatibility({ ...manifest, version, runtime: "daemon" });
  const bundles = await compilePlugin(await resolveEntryPaths(directory));
  return { ...bundles, manifest };
}

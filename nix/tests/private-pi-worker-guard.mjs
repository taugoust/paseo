import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

// Passed as a literal by the immutable wrapper, never read from fixture state.
const configuration = JSON.parse(process.argv[2]);
const env = process.env;
const root = env.PI_PRIVATE_ROOT;
assert(root && isAbsolute(root) && root !== "/", "PI_PRIVATE_ROOT must be explicit");
assert.equal(realpathSync(root), root, "private root must be canonical");
const within = (path) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};
function privatePath(path) {
  assert(path && isAbsolute(path) && within(resolve(path)), `${path} escaped private state`);
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  assert(
    within(realpathSync(parent)) || realpathSync(parent) === root,
    `${path} resolves outside private state`,
  );
}
for (const key of [
  "HOME",
  "PASEO_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_TUI_WORKER_STATE_ROOT",
  "PI_REAL_BIN",
  "PASEO_CLI",
  "PI_PASEO_TUI_BIN",
  "PI_PASEO_UNSAFE_TUI_BIN",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GH_CONFIG_DIR",
  "GLAB_CONFIG_DIR",
  "TASKDATA",
  "TASKRC",
  "HC_SOCKET",
  "HERDR_SOCKET_PATH",
  "PASEO_TMUX_DEFAULT_SOCKET",
  "TMUX_TMPDIR",
])
  privatePath(env[key]);
for (const key of [
  "PI_BACKGROUND_JOB_STORE_ROOT",
  "PI_TUI_WORKER_MANIFEST",
  "PI_SESSION_ROUTING_FILE",
])
  if (env[key]) privatePath(env[key]);
assert.match(env.PASEO_HOST, /^127\.0\.0\.1:[0-9]+$/);
const port = Number(env.PASEO_HOST.split(":")[1]);
assert(port > 0 && port <= 65535 && ![6767, 16767].includes(port), "private Paseo port required");
assert.equal(env.PASEO_LISTEN, env.PASEO_HOST);
assert.equal(env.PASEO_TERMINAL_TOPOLOGY, "1");
assert.equal(env.PI_TUI_WORKER_LAUNCH_MODE, "none");
assert(env.HC_SESSION && env.HC_SESSION !== "default", "private HC_SESSION required");
assert.equal(env.DBUS_SESSION_BUS_ADDRESS, `unix:path=/run/user/${process.getuid()}/bus`);
for (const key of [
  "AGENTSH_SESSION_ID",
  "AGENTSH_PERMISSION_GATE_SOCKET",
  "PI_AGENTSH_ENABLE",
  "PI_SUPERVISED",
  "PI_AUTO",
  "PI_AUTO_GOAL_WORKER_BIN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NODE_OPTIONS",
  "NODE_PATH",
])
  assert(!env[key], `${key} must not be inherited`);
for (const path of (env.PATH ?? "").split(":")) {
  assert(
    path.startsWith("/nix/store/") || (isAbsolute(path) && within(resolve(path))),
    "non-private executable lookup",
  );
  if (!path.startsWith("/nix/store/")) privatePath(path);
}
const socket = env.PASEO_TMUX_DEFAULT_SOCKET;
assert.deepEqual(JSON.parse(env.PASEO_TMUX_SOCKETS), [socket]);
assert.deepEqual(JSON.parse(env.PASEO_HERDR_SOCKETS), [env.HERDR_SOCKET_PATH]);
if (env.TMUX) assert.equal(env.TMUX.split(",")[0], socket, "foreign/default tmux server");
const auth = join(env.PI_CODING_AGENT_DIR, "auth.json");
if (existsSync(auth)) {
  privatePath(auth);
  assert.deepEqual(
    JSON.parse(readFileSync(auth, "utf8")),
    {},
    "only empty private auth is allowed",
  );
}
const [mode, ...args] = process.argv.slice(3);
if (mode === "tmux") {
  // The immutable wrapper always adds -S; reject attempts to override that server.
  for (let i = 0; i < args.length && args[i].startsWith("-"); i++) {
    if (args[i] === "-S") assert.equal(args[++i], socket, "foreign tmux -S");
    else assert.equal(args[i], "-u", "only private -S and -u tmux options are allowed");
  }
} else {
  assert.equal(mode, "worker");
  const launcher = realpathSync(args[0]);
  assert(launcher.startsWith("/nix/store/"), "worker must be immutable");
  assert.equal(realpathSync(env.PI_TUI_WORKER_LAUNCHER), launcher);
  const agent = env.PI_CODING_AGENT_DIR;
  const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
  assert.deepEqual(
    settings.packages.map((path) => realpathSync(path)),
    configuration.packages,
  );
  assert.equal(
    realpathSync(join(agent, "extensions/index.ts")),
    `${configuration.extensions}/index.ts`,
  );
  for (const [name, path] of Object.entries(configuration.skills))
    assert.equal(realpathSync(join(agent, "skills", name)), realpathSync(path));
  const workflows = JSON.parse(readFileSync(join(agent, "defaults/workflows.json"), "utf8"));
  privatePath(workflows.goals.taskData);
  assert.equal(workflows.goals.taskData, env.TASKDATA);
}

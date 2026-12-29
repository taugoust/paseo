# The pi-unsafe extension/package set from nix-config's home/programs/pi/default.nix.
# The fixture supplies PI_PRIVATE_ROOT and its private HOME/XDG/PI/goals/socket env.
# Use worker/bin/pi-tui-worker as PI_TUI_WORKER_LAUNCHER, mode none, and prepend
# worker/bin to PATH for the guarded tmux command. rawPi is the raw Pi package root.
# This matches guardUnsafeWithPermissionGate=false: full autoload, no AgentSH,
# and no unused PI_AUTO_GOAL_WORKER_BIN export or mutable launcher/guard hop.
{
  pkgs,
  piAgentExtensions,
  bridgeSource,
  gitForge,
  rawPi,
  herdr ? piAgentExtensions.packages.${pkgs.stdenv.hostPlatform.system}.herdr,
  herdrCore ? piAgentExtensions.packages.${pkgs.stdenv.hostPlatform.system}.herdr-core,
}:
let
  extensions = piAgentExtensions.lib.mkExtensionBundle {
    inherit pkgs;
    name = "pi-parity-full-extensions";
    packageName = "pi-parity-full-extensions";
    # Match the module's sorted selection, including default issue and subagent dependencies.
    extensions = builtins.sort builtins.lessThan [
      "direnv" "fetch" "btw" "workflows" "openai-accounts" "progress"
      "cache-hit-monitor" "idle-context-warning" "memory" "session-search"
      "openai-fast-mode" "questionnaire" "modal-editor" "reload-on-deploy"
      "slow-mode" "sandbox" "subagent" "subagent-finalizer" "background-job"
      "permission-gate" "ssh" "issue"
    ];
    skills = [ "github-repo-search" "remindctl" ];
    entries = [ "shared/upgrade-floor.ts" "shared/host-maintenance.ts" ];
  };
  bridge = pkgs.callPackage (bridgeSource + "/nix/package.nix") {
    src = bridgeSource;
    pi-agent-extensions = piAgentExtensions.outPath;
  };
  runtime = pkgs.symlinkJoin {
    name = "pi-parity-runtime";
    paths = [
      herdr herdrCore gitForge pkgs.coreutils pkgs.bash pkgs.which pkgs.nodejs_24
      pkgs.systemd pkgs.util-linux pkgs.gnugrep pkgs.gitMinimal pkgs.taskwarrior3
      pkgs.direnv pkgs.ripgrep pkgs.openssh pkgs.jq pkgs.curl pkgs.findutils pkgs.tmux pkgs.procps
    ];
  };
  claudeBridge = piAgentExtensions.packages.${pkgs.stdenv.hostPlatform.system}.pi-claude-bridge;
  forgeSkill = gitForge + "/share/skills/forge-pr";
  guardConfiguration = pkgs.lib.escapeShellArg (builtins.toJSON {
    inherit extensions;
    packages = [ claudeBridge bridge ];
    skills = {
      github-repo-search = extensions + "/skills/github-repo-search";
      remindctl = extensions + "/skills/remindctl";
      forge-pr = forgeSkill;
    };
  });
  guard = "${pkgs.nodejs_24}/bin/node ${./private-pi-worker-guard.mjs} ${guardConfiguration}";
  guardedTmux = pkgs.writeShellApplication {
    name = "tmux";
    text = ''
      ${guard} tmux "$@"
      exec ${pkgs.tmux}/bin/tmux -S "$PASEO_TMUX_DEFAULT_SOCKET" "$@"
    '';
  };
  worker = pkgs.writeShellApplication {
    name = "pi-tui-worker";
    text = ''
      export PATH="${guardedTmux}/bin:$PATH"
      ${guard} worker "$0"
      exec ${rawPi}/bin/pi "$@"
    '';
  };
  workerCommands = pkgs.symlinkJoin {
    name = "pi-parity-private-worker";
    paths = [ worker guardedTmux ];
  };
in
(pkgs.linkFarm "pi-parity-full-launch-packages" [
  { name = "extensions"; path = extensions; }
  { name = "claude-bridge"; path = claudeBridge; }
  { name = "paseo-bridge"; path = bridge; }
  { name = "forge-skill"; path = forgeSkill; }
  { name = "runtime"; path = runtime; }
  { name = "worker"; path = workerCommands; }
  { name = "herdr"; path = herdr; }
  { name = "hc"; path = herdrCore; }
  { name = "tmux"; path = pkgs.tmux; }
]).overrideAttrs (old: {
  # linkFarm otherwise succeeds with dangling targets (including skill subpaths).
  buildCommand = old.buildCommand + ''
    for target in extensions/index.ts claude-bridge/package.json \
      paseo-bridge/extension/index.ts paseo-bridge/plugin/paseo-plugin.json \
      paseo-bridge/shim/pi-paseo-shim.js \
      paseo-bridge/node_modules/@taugoust/pi-terminal/package.json \
      forge-skill/SKILL.md runtime/bin/tmux runtime/bin/herdr runtime/bin/hc \
      worker/bin/pi-tui-worker worker/bin/tmux herdr/bin/herdr hc/bin/hc tmux/bin/tmux; do
      test -e "$out/$target"
    done
    test -x ${rawPi}/bin/pi
    ${pkgs.nodejs_24}/bin/node --check ${./private-pi-worker-guard.mjs}
  '';
})

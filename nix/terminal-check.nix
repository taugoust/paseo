{ pkgs, paseo }:
let
  checked = paseo.overrideAttrs (old: {
    nativeBuildInputs = (old.nativeBuildInputs or [ ]) ++ [ pkgs.tmux pkgs.gitMinimal ];
    postBuild = (old.postBuild or "") + ''
      npm run typecheck:server
      npm run lint -- packages/server/src/server/tmux-topology.ts packages/server/src/server/managed-terminal-records.ts packages/server/src/server/agent/lifecycle-command.ts packages/server/src/terminal/terminal-session-controller.ts
      npm run format:check:files -- packages/server/src/server/tmux-topology.ts packages/server/src/server/managed-terminal-records.ts packages/server/src/terminal/terminal-session-controller.ts nix/tests/tmux-topology.test.mjs nix/tests/tmux-topology-trust.test.mjs nix/tests/tmux-close-live.test.mjs
      node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism --bail=1 \
        packages/server/src/server/tmux-topology.test.ts \
        packages/server/src/server/agent/lifecycle-command.test.ts \
        packages/server/src/server/session/workspace-provisioning/workspace-provisioning-service.test.ts
      node --test scripts/trace-daemon.test.mjs
    '';
  });
in
pkgs.runCommand "paseo-terminal-topology" {
  nativeBuildInputs = [ pkgs.nodejs_24 pkgs.tmux ];
} ''
  export HOME=$TMPDIR/home
  mkdir -m 700 "$HOME"
  export PASEO_INSTALL=${checked}/lib/paseo
  cp -r "$PASEO_INSTALL/nix/tests" tests
  for compiled in 0 1; do
    PASEO_TOPOLOGY_COMPILED=$compiled node --test --test-concurrency=1 \
      tests/tmux-topology.test.mjs tests/tmux-topology-trust.test.mjs tests/tmux-close-live.test.mjs
  done
  (cd "$PASEO_INSTALL"; node --no-experimental-strip-types --input-type=module -e \
    'await import("@taugoust/pi-terminal/topology"); await import("@taugoust/pi-terminal/presentation")')
  mkdir "$out"
  ln -s "$PASEO_INSTALL" "$out/install"
''

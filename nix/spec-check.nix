# One flake check per Quint reference model in spec/, and one per model's differential tests.
# A model is a directory spec/<name>/ with a check.mjs. Its differential tests are
# spec/<name>/diff/run.mjs. Run them all locally with `nix run .#spec`.
{ pkgs, paseo }:

let
  inherit (pkgs) lib;
  specDir = ../spec;
  models = lib.attrNames (
    lib.filterAttrs (
      name: type: type == "directory" && builtins.pathExists (specDir + "/${name}/check.mjs")
    ) (builtins.readDir specDir)
  );
  hasDiff = name: builtins.pathExists (specDir + "/${name}/diff/run.mjs");
  # The model checks need nothing but the models.
  specSource = lib.fileset.toSource {
    root = ../.;
    fileset = specDir;
  };
  modelSuite =
    name:
    pkgs.runCommand "spec-${name}-model"
      {
        nativeBuildInputs = [
          pkgs.git
          pkgs.nodejs_22
          pkgs.quint
        ];
      }
      ''
        source ${./spec-check.sh} ${specSource} ${name} model
      '';
  # The differential tests import the server's TypeScript sources, so they run in the package
  # build, with its npm dependencies, once the workspace dependencies are built.
  packageFilter = import ./source-filter.nix {
    inherit lib;
    root = ../.;
  };
  diffSuite =
    name:
    paseo.overrideAttrs (old: {
      pname = "spec-${name}-diff";
      src = lib.cleanSourceWith {
        src = ../.;
        filter = path: type: packageFilter path type || lib.hasPrefix (toString specDir) path;
      };
      nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.quint ];
      buildPhase = ''
        runHook preBuild
        npm rebuild node-pty
        npm run build:server-deps
        runHook postBuild
      '';
      doCheck = false;
      doInstallCheck = false;
      dontFixup = true;
      installPhase = ''
        export HOME="$TMPDIR/home"
        mkdir -p "$HOME"
        node spec/run.mjs ${name} --diff --sandbox --out "$out"
      '';
    });
in
lib.listToAttrs (
  lib.concatMap (
    name:
    [
      {
        name = "spec-${name}";
        value = modelSuite name;
      }
    ]
    ++ lib.optional (hasDiff name) {
      name = "spec-${name}-diff";
      value = diffSuite name;
    }
  ) models
)

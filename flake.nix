{
  description = "Paseo - self-hosted daemon for AI coding agents";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    {
      self,
      nixpkgs,
    }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
      pkgsFor = system: import nixpkgs { inherit system; };
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          paseo = pkgs.callPackage ./nix/package.nix { };
          versionParts = pkgs.lib.splitString "." paseo.version;
          sourceRevision = if self ? revCount && self.revCount != null then self.revCount else 0;
          buildRevision = sourceRevision - (sourceRevision / 10000) * 10000;
          desktopBuildVersion = pkgs.lib.concatStringsSep "." [
            (builtins.elemAt versionParts 0)
            (builtins.elemAt versionParts 1)
            (toString buildRevision)
          ];
        in
        {
          default = paseo;
          paseo = paseo;
          desktop = pkgs.callPackage ./nix/desktop-package.nix {
            inherit paseo;
            buildVersion = desktopBuildVersion;
          };
        }
      );

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          packages = self.packages.${system};
          license = (builtins.fromJSON (builtins.readFile ./package.json)).license;
        in
        {
          # The package with its behavioral test suites, which the package itself skips.
          paseo = packages.paseo.override { runTests = true; };
          license-metadata =
            assert packages.paseo.meta.license.spdxId == license;
            assert packages.desktop.meta.license.spdxId == license;
            pkgs.runCommand "paseo-license-metadata" { } "touch $out";
        }
        # The Quint reference models in spec/ and their differential tests.
        // import ./nix/spec-check.nix {
          inherit pkgs;
          inherit (packages) paseo;
        }
      );

      apps = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          spec = {
            type = "app";
            program = "${import ./nix/spec-app.nix { inherit pkgs; }}/bin/spec";
          };
        }
      );

      nixosModules.default = self.nixosModules.paseo;
      nixosModules.paseo =
        { pkgs, lib, ... }:
        {
          imports = [ ./nix/module.nix ];
          services.paseo.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.default;
        };

      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          paseo = pkgs.callPackage ./nix/package.nix { };
          nodeModules = pkgs.buildNpmPackage {
            pname = "paseo-dev-node-modules";
            version = paseo.version;
            src = pkgs.lib.cleanSource ./.;
            nodejs = pkgs.nodejs_22;
            npmDeps = paseo.npmDeps;
            npmRebuildFlags = [ "--ignore-scripts" ];
            dontNpmBuild = true;
            installPhase = ''
              mkdir -p $out
              cp -a node_modules $out/
              find $out/node_modules -type l ! -exec test -e {} \; -delete
            '';
          };
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.python3
            ];
            shellHook = ''
              link_root="$PWD/.nix-node_modules"
              rm -rf "$link_root"
              mkdir -p "$link_root/@getpaseo"
              for entry in ${nodeModules}/node_modules/*; do
                name="''${entry##*/}"
                if [ "$name" != "@getpaseo" ]; then
                  ln -s "$entry" "$link_root/$name"
                fi
              done
              ln -s ${nodeModules}/node_modules/.bin "$link_root/.bin"
              node - "$PWD" "$link_root" <<'NODE'
              const fs = require("node:fs");
              const path = require("node:path");
              const [root, linkRoot] = process.argv.slice(2);
              const { workspaces } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
              for (const workspace of workspaces) {
                const dir = path.join(root, workspace);
                const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
                if (manifest.name.startsWith("@getpaseo/")) {
                  const link = path.join(linkRoot, manifest.name);
                  fs.rmSync(link, { recursive: true, force: true });
                  fs.symlinkSync(dir, link, "dir");
                }
              }
              NODE
              if [ -e "$PWD/node_modules" ] && [ ! -L "$PWD/node_modules" ]; then
                echo "Refusing to replace existing non-symlink node_modules" >&2
                return 1
              fi
              ln -sfn "$link_root" "$PWD/node_modules"
            '';
          };
        }
      );
    };
}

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
          license-metadata =
            assert packages.paseo.meta.license.spdxId == license;
            assert packages.desktop.meta.license.spdxId == license;
            pkgs.runCommand "paseo-license-metadata" { } "touch $out";
        }
      );

      releaseChecks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          packages = self.packages.${system};
        in
        {
          # The package with its behavioral test suites, which the package itself skips.
          paseo = packages.paseo.override { runTests = true; };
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
          nodeModulesHash = builtins.substring 0 12 (builtins.hashString "sha256" (toString nodeModules));
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.python3
            ];
            shellHook = ''
              link_root="$PWD/.nix-node_modules-${nodeModulesHash}"
              lock="$link_root.lock"
              if [ ! -f "$link_root/.ready" ]; then
                attempts=0
                until mkdir "$lock" 2>/dev/null; do
                  if [ -f "$link_root/.ready" ]; then break; fi
                  attempts=$((attempts + 1))
                  if [ "$attempts" -ge 300 ]; then
                    echo "Timed out waiting for $lock; remove it if no shell is populating dependencies" >&2
                    return 1
                  fi
                  sleep 0.1
                done
                if [ ! -f "$link_root/.ready" ]; then
                  mkdir -p "$link_root/@getpaseo"
                  for entry in ${nodeModules}/node_modules/*; do
                    name="''${entry##*/}"
                    if [ "$name" != "@getpaseo" ]; then
                      ln -s "$entry" "$link_root/$name"
                    fi
                  done
                  ln -s ${nodeModules}/node_modules/.bin "$link_root/.bin"
                  node -e 'const fs=require("node:fs"),path=require("node:path"),[root,linkRoot]=process.argv.slice(1),{workspaces}=JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));for(const workspace of workspaces){const dir=path.join(root,workspace),manifest=JSON.parse(fs.readFileSync(path.join(dir,"package.json"),"utf8"));if(manifest.name.startsWith("@getpaseo/"))fs.symlinkSync(dir,path.join(linkRoot,manifest.name),"dir");}' "$PWD" "$link_root"
                  touch "$link_root/.ready"
                fi
                rmdir "$lock" 2>/dev/null || true
              fi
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

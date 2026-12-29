{ callPackage, fetchFromGitHub }:
let
  source = fetchFromGitHub {
    owner = "taugoust";
    repo = "pi-agent-extensions";
    rev = "fb8e80878544eebe03be4a8749c1049bfd1af138";
    hash = "sha256-rPB/5tUstlgqu7ab99xtEJ3yOJ2ClIvNGv7zDk9eaVg=";
  };
in
callPackage "${source}/terminal/package.nix" { }

{ callPackage, fetchFromGitHub }:
let
  source = fetchFromGitHub {
    owner = "taugoust";
    repo = "pi-agent-extensions";
    rev = "6f6c8a629cfb86ccba8e49f6f0e6c439b98bbefc";
    hash = "sha256-tw08C4yh5H9eitOJd+rz0N1TsJHT7zNvXOX3ynToHS0=";
  };
in
callPackage "${source}/terminal/package.nix" { }

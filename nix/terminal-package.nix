{ callPackage, fetchFromGitHub }:
let
  source = fetchFromGitHub {
    owner = "taugoust";
    repo = "pi-agent-extensions";
    rev = "1c43c47a59afd10b21e2f3a0a87818d1990d8fbe";
    hash = "sha256-F7Iqjli5dEbR7W6HZVf6n+vaBEoqGi6LYLu7A2Oldfk=";
  };
in
callPackage "${source}/terminal/package.nix" { }

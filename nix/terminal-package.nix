{ callPackage, fetchFromGitHub }:
let
  source = fetchFromGitHub {
    owner = "taugoust";
    repo = "pi-agent-extensions";
    rev = "98e9b4f4ebe800ab232bfe4a736c03e302511ca6";
    hash = "sha256-MBeE8pef+V9GcpqdCcgRNGRs8V5osBc1EoCQ/GY/phU=";
  };
in
callPackage "${source}/terminal/package.nix" { }

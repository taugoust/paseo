{ callPackage, fetchFromGitHub }:
let
  source = fetchFromGitHub {
    owner = "taugoust";
    repo = "pi-agent-extensions";
    rev = "ccbe27e74454f040749f1d46d4adc1235144559a";
    hash = "sha256-xvJR69IUiUk0QrvdIMIhJNcX2PP4pNWVeJCLlF+KXVk=";
  };
in
callPackage "${source}/terminal/package.nix" { }

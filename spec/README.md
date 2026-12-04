# Reference models

Each directory here is a Quint model of one part of Paseo. A model describes how that part should
behave. It is checked on its own, and its differential tests replay model traces against the real
code to find where the two disagree.

| Model                                | What it covers                                       |
| ------------------------------------ | ---------------------------------------------------- |
| [pi-provider](pi-provider/README.md) | Pi turns, Stop, archive, switch and hidden subagents |

## Running them

The differential tests import the server's TypeScript sources, so set up the checkout once:

```sh
npm ci
npm run build:server-deps
```

Then run everything, like a test suite:

```sh
nix run .#spec
```

That runs every model's checks, then its differential tests, against the working tree, and ends
with a summary. Narrow it down:

```sh
nix run .#spec -- pi-provider          # one model
nix run .#spec -- --model              # model checks only
nix run .#spec -- --diff               # differential tests only
```

`nix flake check` runs the same suites as separate checks, `spec-<model>` and `spec-<model>-diff`.
The differential check builds the npm workspace first, inside the package build.

## What a failure means

- A model check fails: the model breaks one of its own rules, or a change made a state
  unreachable. Fix the model.
- A differential test reports an unexpected rule: the real code does something the model doesn't
  allow. Either the code has a bug (file an issue and list the rule in `diff/expected.json` with
  it), or the model is wrong (fix the model).
- A differential test reports a stale rule: a listed mismatch no longer happens, usually because
  the bug was fixed. Remove the entry.

## Adding a model

Create `spec/<name>/` with a `check.mjs` that accepts `--out DIR`. Add `diff/run.mjs` for
differential tests, accepting `--out DIR` and `--sandbox`. The flake picks both up on its own.
See [pi-provider](pi-provider/README.md) for the conventions.

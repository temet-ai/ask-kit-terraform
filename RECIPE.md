# Recipe: terraform kit

## What it answers

Terraform or OpenTofu questions about one repository: which roots and modules there are and what
each creates, a root's variables (which have no default) and outputs, where a resource, module or
variable is defined and who calls it, required providers and what the lock file pins, whether
`fmt`, `validate`, tflint and Checkov pass and why one fails, whether a branch passes the whole
pull request check (fmt, init, lock file, validate, test, tflint, Checkov and Trivy on each unit it
changes), what a plan would change, what the state holds. It changes things when asked: apply, destroy, import, state edits, taint, workspaces,
an init that writes the lock file.

## What it needs

- Nothing for the static questions.
- `terraform` or `tofu` for validate, plan and state; `tflint` for tflint; `checkov` on PATH, or
  `uv`/`uvx` to run it.
- The backend's credentials for a plan, the state and the outputs. With none, the kit reports
  `problem: "credentials"` (or `"backend-config"`, `"variables"`) and stops.

## What it reads and runs

- `.tf` files and `*.tfvars*` names (never values) and `.terraform.lock.hcl`, through a small HCL
  block scanner (`lib/hcl.mjs`: blocks, labels, attribute source text, line numbers; heredocs,
  nested braces and comments handled) and `lib/tf.mjs` (folders, module resolution through local
  `source`s, root vs module, lock file, version constraints).
- Runs `terraform`/`tofu`, `tflint` and `checkov` with no shell and a timeout. Every terraform call
  gets `TF_DATA_DIR` in the kit's state folder, `TF_INPUT=0`, `-input=false` where the command
  takes it, and no `TF_LOG`. `init` carries `-lockfile=readonly`; when that cannot work (no lock
  file, a lock that does not fit the platform) the init runs in a copy of the repository in the
  state folder. A plan is saved in the state folder with `-lock=false`.
- Sorts every command into read or change (`classifyTf`, `classifyTool`). Changes need `act`.
  `fmt` is a read only with `-check`; `init` only with `-lockfile=readonly`; unknown subcommands
  are changes. Refuses `login`, `logout`, `console`, `-input=true`, `state pull`.
- Masks `show -json` (the sensitive trees of a state and a plan, sensitive outputs and variables),
  `output -json|-raw`, token shapes, URL passwords, `NAME=secret` pairs, ANSI codes.

## Rebuild it from an empty folder

Write `ask-kit.toml` with `says` in the words people use, `keywords`, a few narrow `patterns` (they
route plain questions here with no model; check that they leave questions about commits, sessions,
CI and general code alone),
`route_hint`, `cite`, `acts` (every change the CLI can make), `reads` (the commands agents type by
hand for the same answers), one `module` source named `terraform`, settings `TF_BIN` (detect:
terraform, else tofu) and `WORKDIR` (detect: git root, else the folder), `state_key = "${WORKDIR}"`.
The module exports `make({settings, push, cwd, act})` returning a client with: static reading
(`repo`, `folder`, `references`, `closure`, `tfvars`, `lock`, `satisfies`, `locate`); `run(...args)`
and `json(...args)` for the CLI; `tool(name, ...args)` for tflint and checkov; `init`, `validate`,
`fmt`, `lint`, `security`, `plan`, `state`, `outputs` returning structured results; `argv(args)` (the
exact command, without running it, for tests). The executor and PATH lookup are injectable. Describe
it exactly in `api.d.ts`.

`lib/gate.mjs` is the pull request check: changed units from `git diff --name-only base...HEAD`
(the folder under `roots/` or `modules/`, else the file's folder), callers of a changed module from a
`source = "...modules/<name>"` scan, `git archive HEAD` into a temporary folder, then per unit fmt,
an offline init (inits one at a time: they share the plugin cache), the lock file against
`git show HEAD:<unit>/.terraform.lock.hcl`, offline validate and `test -json` (summarised by
`testFailures`), the repository's `eachUnit` commands, tflint, Checkov and Trivy, the rest four units
at a time with output kept in unit order. Settings from `.ask-kit/terraform.json`, parameters over
them. The program runner and git are injectable for tests. `bin/gate.mjs` runs it with Node.js alone
(`base=`, `bin=`, `parallel=`), for CI and for runs longer than a shot.

Scripts: `layout`, `inputs`, `find`, `providers`, `checks`, `gate`, `runtime`. Tests: the HCL scanner, the
read/change classifier for every verb with and without `act`, the refusals, masking, each script
over a made-up repository with a fake executor, and the routing patterns against every bench
question of this kit and against questions they must leave alone.

Verify with a toy configuration (null, random and local providers, a local backend) in a scratch
folder: `plan`, `apply` with act, `state`, `outputs` (a sensitive one masked), `taint`, `destroy`.

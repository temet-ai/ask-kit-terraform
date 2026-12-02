# ask-kit-terraform

An [ask-kit](https://github.com/temet-ai/ask-kit) kit that lets your coding agent's `ask` tool
answer questions about a Terraform (or OpenTofu) repository, its checks, a plan and its state, and
act on it when asked. A cheap model reads the `.tf` files with a small block scanner and runs
`terraform` (or `tofu`), `tflint` and Checkov outside your agent's context, then answers with
`file:line`, resource addresses, check ids and versions, instead of your agent reading the whole
tree.

Questions of these kinds, which agents used to answer by hand:

- Which roots and modules does this repository have, and what does each create?
- Which variables does this root need, and which have no default?
- Where is this resource defined, and which modules call the module that holds it?
- Does it pass `fmt`, `validate`, tflint and Checkov, and why does a check fail?
- Does this pull request pass the whole Terraform check before it merges (fmt, init, the lock file,
  validate, test, tflint, Checkov and Trivy on every root and module it changes)?
- Which providers and versions does it require, and what does the lock file pin?
- What would a plan of this root change? What does its state say about an address?

## Install

You need [ask-kit](https://github.com/temet-ai/ask-kit#set-it-up). The static questions (what is
defined, what is required, who calls whom) need no program installed. The rest use whichever of these are
on your PATH: `terraform` or `tofu`, `tflint`, and `checkov` (else `uv run checkov` when the
repository pins it with uv, else `uvx checkov`).

Paste this into your agent:

```
Read ~/.config/ask-kit/AGENTS.md, then add this kit: github.com/temet-ai/ask-kit-terraform
```

Or run it yourself:

```sh
ask-kit kit install temet-ai/ask-kit-terraform        # shows what it reads, changes and runs
ask-kit kit install temet-ai/ask-kit-terraform --yes  # installs and enables it
```

Restart your agents so `ask` lists `terraform`.

## Settings

| Setting | Default | What it is |
|---|---|---|
| `TF_BIN` | `terraform`, else `tofu`, whichever is on PATH | The program to run |
| `WORKDIR` | the git root of the folder your agent works in, else that folder | The repository to answer about |

Set them in the environment or in ask-kit's config as `domains.terraform.settings.<NAME>`.

## What it carries

| | |
|---|---|
| Scripts | `layout` (roots and modules, what each creates, who calls each module), `inputs` (a folder's variables, which have no default and where a tfvars file sets them, and its outputs), `find` (where a resource, module, variable or module folder is defined, who calls it and where it is mentioned), `providers` (required providers and versions, what the lock file pins, whether the pin fits, the Terraform version), `checks` (fmt, validate, tflint and Checkov, each failure with file:line), `gate` (the pull request check: every step on each root and module the branch changes, exit 1 on a failure; see below), `runtime` (a plan, the state or the outputs against the real backend) |
| Static reading | A block scanner for `resource`, `data`, `module`, `variable`, `output`, `provider`, `locals`, `terraform` and its `required_providers` and `backend`. No init, no credentials. It does not see `.tf.json`, or resources a `dynamic` block makes. |

Each script also runs with no model: `ask-kit run terraform layout`, or
`ask(do: "terraform.layout")` from an agent.

## The pull request check

`ask-kit run terraform gate` (or `ask(do: "terraform.gate")`) is the check a branch that changes
Terraform must pass before it merges, as one command for a CI job, a pre-push step or a merge
stage. It finds the roots and modules the branch changes against its base, adds the roots whose
code calls a changed module, copies the committed tree (`git archive HEAD`) to a temporary folder,
and runs on each unit:

1. `fmt -check -recursive -diff`
2. `init -backend=false`, then the lock file compared with the committed one
3. `validate`
4. `test -json`, with only the failing runs, errors and the summary kept in the report
5. the repository's own per-unit checks, if it names any
6. `tflint` (after `tflint --init` when the repository has a `.tflint.hcl`)
7. Checkov (`--framework terraform`, with the repository's `.checkov.yaml`)
8. Trivy (`config --severity HIGH,CRITICAL`, with the repository's `.trivyignore`)

`init`, `validate` and `test` run with every cloud credential removed (AWS, Databricks, Azure,
Google variables unset, their config files pointed at `/dev/null`), so a test cannot reach an
account. Nothing is written into your checkout; providers are cached in `TF_PLUGIN_CACHE_DIR`
(default `~/.cache/opentofu/plugins` or `~/.cache/terraform/plugins`). Inits run one at a time,
since they share that cache; the rest runs on four units at a time, and Trivy one at a time.

It exits 1 when anything fails, printing each failure's output under `== <unit>: <step>: failed`
and then the list of what failed. A branch that changes nothing fails; a branch that changes no
Terraform passes with nothing to run.

What differs per repository goes in `.ask-kit/terraform.json` at its root; parameters (`base`,
`bin`, `parallel`) override it:

```json
{
  "bin": "tofu",
  "base": "origin/main",
  "unitDirs": ["roots", "modules"],
  "skipUnits": "/tests/fixtures/",
  "eachUnit": [{ "label": "tags", "run": ["sh", "checks/tags.sh", "{unit}", "{test_json}"] }],
  "once": [{ "label": "tag check self-test", "run": ["sh", "checks/tags-test.sh"] }],
  "trivySeverity": "HIGH,CRITICAL",
  "parallel": 4,
  "advice": "Fix these, or skip a Checkov or Trivy finding only where the design accepts the risk, with the reason beside the skip."
}
```

Where ask-kit is not installed (a CI runner), or a branch changes so many units that the check
outlasts an ask-kit shot (300 s from `ask-kit run`), run the same check with Node.js alone from the
repository: `node <kit>/bin/gate.mjs [base=...] [bin=...] [parallel=...]`. It needs no packages.
In CI, clone this repository at a commit and run it from the checkout being checked.

A branch cut before the file was added reads it from the base branch.

`eachUnit` commands run in the copy for every unit, with `{unit}` and `{test_json}` (the unit's
`test -json` output) filled in; `once` commands run once at the end. Every key is optional.

## Nothing is written into your repository by a read

- Every `terraform` call runs with `TF_DATA_DIR` in the kit's state folder
  (`~/.local/state/ask-kit/terraform-kit/<repository>`), so there is no `.terraform` folder in your
  tree.
- `init` is read-only (`-lockfile=readonly`): providers install into the state folder and the lock
  file is verified, not written. A folder with no lock file, or one that does not fit your
  platform, is initialised in a copy of the repository kept in the state folder, and the answer
  says so.
- A plan is saved in the state folder with `-lock=false -input=false`.
- Checkov runs from the state folder, so stray result files land there.

## What it can change

When the request asks for a change, it runs `terraform apply`, `destroy`, `import`, `refresh`,
`state mv|rm|push|replace-provider`, `taint`, `untaint`, `force-unlock`, `workspace
new|delete|select`, an `init` that writes the lock file or upgrades providers, `get`, `test`,
`providers lock|mirror`, `fmt` (which rewrites files), `tflint --fix` and Checkov runs that write
a baseline or result file, as you, with your credentials. A question never changes anything:
`terraform.mjs` sorts every command into reading or changing, and a changing one is refused unless
the caller asked for a change (`act`). It refuses `login`, `logout`, `console` and anything that
could wait for a person.

## Secrets

Answers go to a cloud model, so output never carries a credential: sensitive values in
`show -json`, `output -json` and `output -raw` are masked, a sensitive `output -raw` is refused,
`state pull` (the raw state) is refused, token shapes, URL passwords and `NAME=secret` pairs are
masked in everything, and tfvars files are listed by the names they set, never their values.

## Tests

```sh
npm test    # node --test test/, offline, no Terraform needed
```

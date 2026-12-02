interface TfResult { code: number; out: string; err: string; timedOut?: boolean; problem?: "credentials" | "backend-config" | "variables" | "lockfile" | "not-initialized" | "locked"; missingVariables?: string[] }
interface Diag { severity: string; summary: string; detail?: string; file: string | null; line: number | null }
interface Folder {
  dir: string; path: string; kind: "root" | "module" | "test" | "example"; files: string[]; tests: string[];
  resources: Block[]; data: Block[]; modules: ModuleCall[]; variables: Variable[]; outputs: Output[]; locals: { name: string; file: string; line: number }[];
  providers: { name: string; alias: string | null; address: string; file: string; line: number }[];
  requiredVersion: string | null; requiredProviders: Record<string, { source: string; version: string | null; file: string; line: number }>;
  backend: { type: string; keys: string[]; partial: boolean; file: string; line: number } | null; cloud: object | null;
  usedBy: { from: string; name: string; file: string; line: number }[]; moved: number; imports: number; checks: number; parseNotes: string[];
}
interface Block { kind: "resource" | "data"; type: string; name: string; address: string; file: string; line: number; multiple: "count" | "for_each" | null; provider: string | null }
interface ModuleCall { name: string; address: string; source: string | null; kind?: "local" | "registry" | "git" | "archive" | "other"; target?: string; targetExists?: boolean; version: string | null; multiple: string | null; inputs: string[]; file: string; line: number }
interface Variable { name: string; type: string | null; required: boolean; hasDefault: boolean; default?: string; sensitive: boolean; nullable?: false; validations: number; description: string | null; file: string; line: number }
interface Output { name: string; sensitive: boolean; description: string | null; value: string | null; file: string; line: number }

declare const terraform: {
  bin: string;       // "terraform" or "tofu"
  workdir: string;   // the repository, absolute
  stateDir: string;  // the kit's folder for init data, plan files and caches: outside the repository
  act: boolean;      // true when this ask may change things

  // ---- static reading: no init, no credentials, no binary ----

  // Every folder with .tf files under `from` (default: the repository) as a Folder: blocks with file:line, variables (default masked when sensitive
  // or named like a secret), outputs, required providers, backend, `usedBy` (callers through local module sources). kind is "module" when some
  // module block's local source points at the folder, "test" under tests/, "example" under examples/, else "root". Dynamic blocks and .tf.json are not seen.
  repo(o?: { from?: string }): Folder[];
  // One folder by path (relative to the repository); throws with the list of folders when there is none.
  folder(path: string): Folder;
  // Where an address (aws_s3_bucket.logs, var.x, module.y) is mentioned in a folder's expressions: [{path, file, line, in, attribute}].
  references(folder: Folder, address: string): { path: string; file: string; line: number; in: string; attribute: string }[];
  // The root plus every folder it reaches through local module sources.
  closure(path: string): Folder[];
  // Names a folder's tfvars files set (values are never read out): [{file, loadedAutomatically, sets}].
  tfvars(path: string): { file: string; loadedAutomatically: boolean; sets: string[] }[];
  // The folder's .terraform.lock.hcl: [{source, version, constraints, hashes, line}] or null.
  lock(path: string): { source: string; version: string | null; constraints: string | null; hashes: number; line: number }[] | null;
  // Does a version satisfy a Terraform constraint such as "~> 6.69, < 7"? null when unreadable.
  satisfies(version: string, constraint: string): boolean | null;
  countBy<T>(list: T[], key?: string): Record<string, number>;
  // The nearest file called `name` in a folder, above it or directly below it: its path relative to the repository, or null.
  locate(name: string, from?: string): string | null;

  // ---- the CLI ----

  // Any terraform subcommand, no shell: pass each argument separately; a leading "-chdir=<folder>" (relative to the repository) picks the folder.
  // Every command runs with TF_DATA_DIR in stateDir, so nothing is written into the repository; commands that need providers are initialised
  // first (a read-only init), and -input=false is added where the command takes it. Never throws on a non-zero exit; `problem` classifies a failure.
  // Reads: validate -json, fmt -check, providers [schema -json], graph, show [-json] [planfile], state list|show <address>, output [-json|-raw <name>],
  //   workspace list|show, version, metadata functions -json, plan (a plan file is written to stateDir only; -lock=false is added).
  // Changes need terraform.act: apply, destroy, import, refresh, state mv|rm|push|replace-provider, taint, untaint, force-unlock, workspace new|delete|select,
  //   init without -lockfile=readonly (writes the lock file) or with -upgrade, get, test, providers lock|mirror, fmt without -check, plan -generate-config-out.
  // Refused: login, logout, console, -input=true, `state pull` (the raw state holds secrets: use state() or show -json).
  // Sensitive values in `show -json`, `output -json` and `output -raw` are masked; a sensitive `output -raw <name>` is refused.
  run(...args: string[]): Promise<TfResult>;
  json(...args: string[]): Promise<any>; // run, parsed; throws on a non-zero exit
  // tflint or checkov, with the same read/change sorting (tflint --fix and checkov --create-baseline or file outputs change things; --langserver never ends).
  // checkov runs from the state folder (stray result files land there) and, when it is not on PATH, through `uv run` (repository pins it) or `uvx`.
  tool(name: "tflint" | "checkov", ...args: string[]): Promise<TfResult & { via: string }>;
  // The exact command a call would run, without running it: {bin, args, env, cwd, changing, sub, rest, dir}. Throws what run would throw.
  argv(args: string[]): { bin: string; args: string[]; env: Record<string, string>; cwd: string; changing: boolean; sub: string; rest: string[]; dir: string };
  version(): Promise<{ bin: string; version: string | null; platform: string | null; installed: boolean; tflint: boolean; checkov: boolean; uv: boolean }>;

  // ---- the checks and what needs a backend: structured, masked ----

  // A read-only init (-lockfile=readonly, data in stateDir). A folder with no usable lock file is initialised in a copy of the repository in stateDir
  // instead and the result says so (note). backend: true initialises the backend too; backendConfig fills a partial `backend "s3" {}` ("key=value" or a file).
  init(path: string, o?: { backend?: boolean; backendConfig?: string[] }): Promise<{ ok: boolean; dir: string; backend: boolean; note?: string; problem?: string; error?: string }>;
  validate(path: string): Promise<{ ok: boolean; valid?: boolean; errors?: number; warnings?: number; diagnostics?: Diag[]; stage?: string; problem?: string; error?: string }>;
  fmt(path: string, o?: { recursive?: boolean }): Promise<{ ok: boolean; formatted?: boolean; unformatted?: string[]; error?: string }>; // fmt -check -recursive
  // tflint --format json for a folder; --init runs once when its plugins are missing. config defaults to the nearest .tflint.hcl above the folder.
  lint(path: string, o?: { recursive?: boolean; config?: string }): Promise<{ ok: boolean; config?: string | null; issues?: { rule: string; severity: string; message: string; file: string | null; line: number | null; link?: string }[]; errors?: Diag[]; byRule?: Record<string, number>; bySeverity?: Record<string, number>; error?: string }>;
  // Checkov over a folder with the repository's .checkov.baseline when there is one (the folder the baseline sits in is scanned; failures are filtered to `path`).
  security(path: string, o?: { framework?: string; baseline?: string | false }): Promise<{ ok: boolean; scanned?: string; via?: string; baseline?: string | null; summary?: any; failed?: { id: string; name: string; resource: string; file: string; line: number | null; guideline?: string }[]; byCheck?: Record<string, number>; error?: string }>;
  // The pull request check (lib/gate.mjs): every step on each root and module the branch changes against its base, in a temporary copy of the
  // committed tree, init/validate/test with no cloud credentials. Settings from the repository's .ask-kit/terraform.json; o overrides them.
  // text is the report (failures under "== <unit>: <step>: failed", then "Failed:" and the list); failed holds the step labels.
  gate(o?: { base?: string; bin?: "terraform" | "tofu"; parallel?: number; unitDirs?: string[]; skipUnits?: string; eachUnit?: { label: string; run: string[] }[]; once?: { label: string; run: string[] }[]; trivySeverity?: string; advice?: string }): Promise<{ ok: boolean; base: string; bin: string; settings: string | null; units: string[]; failed: string[]; text: string }>;
  // A plan of a root against its real backend, saved in stateDir with -lock=false; a masked summary. Failure reports stage and problem
  // ("credentials", "backend-config", "variables" with missingVariables) instead of guessing. backend: false plans against an empty local state.
  plan(path: string, o?: { vars?: Record<string, unknown>; varFiles?: string[]; destroy?: boolean; refreshOnly?: boolean; target?: string[]; backend?: boolean; backendConfig?: string[] }): Promise<{ ok: boolean; hasChanges?: boolean; counts?: Record<string, number>; changes?: { address: string; type: string; actions: string[]; action: string; reason?: string; changedAttributes?: string[] }[]; outputs?: { name: string; actions: string[] }[]; stage?: string; problem?: string; missingVariables?: string[]; error?: string }>;
  // What the state of a root holds (show -json, masked): addresses by type; with address, that resource's values; a name that is not exact returns matching addresses.
  state(path: string, o?: { address?: string; backend?: boolean; backendConfig?: string[] }): Promise<{ ok: boolean; empty?: boolean; count?: number; byType?: Record<string, number>; resources?: { address: string; mode: string; type: string; provider: string }[]; outputs?: { name: string; sensitive: boolean; value: unknown }[]; resource?: { address: string; type: string; values: any }; matches?: string[]; stage?: string; problem?: string; error?: string }>;
  outputs(path: string, o?: { backend?: boolean; backendConfig?: string[] }): Promise<{ ok: boolean; outputs?: { name: string; sensitive: boolean; value: unknown }[]; problem?: string; error?: string }>;
};

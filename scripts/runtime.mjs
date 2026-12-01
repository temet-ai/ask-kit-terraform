export const meta = {
  purpose:
    "What a root would do or holds, using the real backend: `plan` (what a plan would change: counts by action, each address with its action and, for updates, the attributes that change; saved in the kit's state folder, lock disabled, nothing applied), `state` (what the state holds: addresses by type, and with `address` that resource's values with sensitive ones masked), `outputs` (the state's outputs, sensitive ones masked). A missing credential, backend setting or variable is reported as such with the one thing to supply, not guessed around. Needs init of the backend, so it needs the backend's credentials.",
  params: {
    path: "the root folder",
    what: "'plan' (default), 'state' or 'outputs'",
    address: "state: a resource address such as module.x.aws_s3_bucket.y",
    vars: "plan: {name: value} for -var",
    varFiles: "plan: tfvars files",
    backendConfig: "partial backend settings, as 'key=value' strings or a file path, for a backend block left empty",
    destroy: "plan: plan a destroy",
    backend: "false: ignore the remote backend and plan against an empty local state (default true)",
  },
  returns:
    "plan: {ok, hasChanges, counts, changes:[{address, type, action, reason, changedAttributes}], outputs} | state: {ok, empty, count, byType, resources, outputs, resource?|matches?} | outputs: {ok, outputs:[{name, sensitive, value}]} | on failure {ok:false, stage, problem:'credentials'|'backend-config'|'variables'|'lockfile'|'not-initialized'|'other', missingVariables?, say, error, declaredOutputs?}",
  example: 'await scripts.run("runtime", { path: "terraform/roots/app", what: "plan", vars: { env: "dev" } })',
};

const SAY = {
  credentials: "The backend or a provider needs credentials and none usable were found (missing, wrong profile or expired). Nothing was changed; log in for the account and ask again.",
  "backend-config": "The backend block is partial or incomplete: pass its settings as backendConfig (key=value or a file), the way the repository's own init wrapper does.",
  variables: "The root needs values for variables that have no default: pass them as vars or varFiles.",
  lockfile: "The folder has no usable .terraform.lock.hcl; a read-only init cannot choose provider versions.",
  "not-initialized": "The root is not initialised.",
  locked: "The state is locked by another run.",
};

export default async function ({ terraform }, { path, what = "plan", address, vars, varFiles, backendConfig, destroy, backend } = {}) {
  if (!path) throw new Error("runtime needs path: a root folder");
  const o = { ...(backendConfig ? { backendConfig: [].concat(backendConfig) } : {}), ...(backend === false ? { backend: false } : {}) };
  let r;
  if (what === "plan") r = await terraform.plan(path, { ...o, vars, varFiles, destroy });
  else if (what === "state") r = await terraform.state(path, { ...o, address });
  else if (what === "outputs") r = await terraform.outputs(path, o);
  else throw new Error("what is 'plan', 'state' or 'outputs'");
  if (r.ok === false) {
    r.say = SAY[r.problem] ?? "The command failed; see error.";
    if (what === "outputs") {
      try {
        r.declaredOutputs = terraform.folder(path).outputs.map((x) => ({ name: x.name, sensitive: x.sensitive, file: x.file, line: x.line }));
      } catch {}
    }
  }
  return r;
}

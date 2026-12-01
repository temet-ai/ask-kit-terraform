export const meta = {
  purpose:
    "What a root or module takes and gives: its variables (type, default, which have none and so must be supplied, sensitive, which tfvars file sets each) and its outputs (sensitive or not, description, the expression). Static: no init. Defaults of sensitive variables and of variables named like a secret are masked; tfvars values are never read out, only which names a file sets.",
  params: { path: "the root or module folder, relative to the repository" },
  returns:
    "{path, kind, required:[names with no default], variables:[{name, type, required, default, sensitive, nullable, validations, description, file, line, suppliedBy}], outputs:[{name, sensitive, description, value, file, line}], tfvars:[{file, loadedAutomatically, sets:[names]}], note}",
  example: 'await scripts.run("inputs", { path: "terraform/roots/app" })',
};

export default async function ({ terraform }, { path } = {}) {
  if (!path) throw new Error("inputs needs path: a folder with .tf files; run the layout script to list them");
  const f = terraform.folder(path);
  const tfvars = terraform.tfvars(path);
  const supplied = {};
  for (const t of tfvars) for (const n of t.sets) (supplied[n] ??= []).push(t.file);
  const variables = f.variables.map((v) => ({ ...v, suppliedBy: supplied[v.name] ?? [] }));
  const required = variables.filter((v) => v.required).map((v) => v.name);
  return {
    path: f.path,
    kind: f.kind,
    required,
    variables,
    outputs: f.outputs,
    tfvars,
    note:
      f.kind === "root"
        ? `A value with no default must be given with -var, -var-file, a tfvars file or TF_VAR_<name>${required.length && !tfvars.length ? "; this folder has no tfvars file checked in (a wrapper script may write one)" : ""}.`
        : "This is a module: its callers pass the variables (see `usedBy` in layout, or the module blocks that point here).",
  };
}

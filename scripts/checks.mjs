export const meta = {
  purpose:
    "Does the repository pass its checks, and why not: `terraform fmt -check`, `terraform validate` (a read-only init in the kit's state folder; nothing is written into the repository), tflint (with the repository's .tflint.hcl, plugins installed when it asks for them) and Checkov (with the repository's baseline when it has one). Each failure comes with file:line. Skips a tool that is not installed and says so.",
  params: {
    path: "a folder to check (default: the whole repository; validate runs on each root under it)",
    only: "a list of 'fmt', 'validate', 'tflint', 'checkov' (default: all four)",
    maxRoots: "most roots to validate (default 12; each is an init and a validate)",
  },
  returns:
    "{path, summary:{fmt, validate:{passed, failed, errored}, tflint:{issues}|null, checkov:{failed}|null}, fmt:{unformatted:[file]}, validate:[{path, valid, diagnostics:[{severity, summary, detail, file, line}]|error}], tflint:{config, issues:[{rule, severity, message, file, line}], byRule, errors}, checkov:{baseline, scanned, summary, failed:[{id, name, resource, file, line}], byCheck}}",
  example: 'await scripts.run("checks", { only: ["fmt", "tflint"] })',
};

export default async function ({ terraform }, { path = ".", only, maxRoots = 12 } = {}) {
  const want = new Set(only?.length ? [].concat(only) : ["fmt", "validate", "tflint", "checkov"]);
  const out = { path, summary: {} };
  const guard = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      return { ok: false, error: String(e.message ?? e).slice(0, 500) };
    }
  };
  const v = await terraform.version();
  if (!v.installed && (want.has("fmt") || want.has("validate"))) {
    for (const k of ["fmt", "validate"]) if (want.has(k)) out[k] = { skipped: `${v.bin} is not installed` };
    want.delete("fmt");
    want.delete("validate");
  }
  const jobs = [];
  if (want.has("fmt")) jobs.push(async () => {
    out.fmt = await guard(() => terraform.fmt(path));
    out.summary.fmt = out.fmt.ok ? (out.fmt.formatted ? "pass" : `${out.fmt.unformatted.length} file(s) not formatted`) : "error";
  });
  if (want.has("validate")) jobs.push(async () => {
    const folders = terraform.repo({ from: path });
    let roots = folders.filter((f) => f.kind === "root");
    if (!roots.length) roots = folders.slice(0, 1);
    const skipped = roots.length - Math.min(roots.length, maxRoots);
    roots = roots.slice(0, maxRoots);
    // The first root installs providers into the shared cache on its own; the rest run four at a time.
    out.validate = [];
    if (roots.length) out.validate.push(await guard(() => terraform.validate(roots[0].path)));
    const rest = roots.slice(1);
    const results = new Array(rest.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, rest.length) }, async () => {
      while (next < rest.length) {
        const i = next++;
        results[i] = await guard(() => terraform.validate(rest[i].path));
      }
    }));
    // An init that failed while others installed into the same provider cache is tried once more, alone.
    for (let i = 0; i < rest.length; i++) if (results[i]?.stage === "init") results[i] = await guard(() => terraform.validate(rest[i].path));
    out.validate.push(...results);
    out.summary.validate = { passed: out.validate.filter((x) => x.ok && x.valid).length, failed: out.validate.filter((x) => x.ok && !x.valid).length, errored: out.validate.filter((x) => !x.ok).length, ...(skipped > 0 ? { notRun: skipped } : {}) };
  });
  if (want.has("tflint")) jobs.push(async () => {
    if (!v.tflint) out.tflint = { skipped: "tflint is not installed" };
    else {
      // Run where the repository's config is: a folder that holds .tflint.hcl, recursively; a single root with that config otherwise.
      const conf = terraform.locate(".tflint.hcl", path);
      const dir = conf ? conf.replace(/\/?\.tflint\.hcl$/, "") || "." : path;
      const single = path !== "." && terraform.repo({ from: path }).some((f) => f.path === path);
      out.tflint = await guard(() => terraform.lint(single ? path : dir, { recursive: !single, config: conf }));
      out.summary.tflint = out.tflint.ok === false && !out.tflint.issues ? "error" : { issues: out.tflint.issues?.length ?? 0 };
    }
  });
  if (want.has("checkov")) jobs.push(async () => {
    out.checkov = await guard(() => terraform.security(path));
    out.summary.checkov = out.checkov.ok === false && !out.checkov.failed ? "error" : { failed: out.checkov.failed?.length ?? 0 };
  });
  await Promise.all(jobs.map((j) => j()));
  return out;
}

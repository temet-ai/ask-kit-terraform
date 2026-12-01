export const meta = {
  purpose:
    "Which providers and versions a root requires (its own required_providers and those of the local modules it calls), which version its .terraform.lock.hcl pins, and whether the pin satisfies every constraint; the required_version of Terraform against the installed one; the backend. Static: no init.",
  params: { path: "a root or module folder (default: every root)" },
  returns:
    "{terraform:{installed, bin}, roots:[{path, kind, requiredVersion:[{constraint, from:[folders]}], installedSatisfies, backend, lockFile:boolean, providers:[{name, source, constraints:[{version, from, file, line}], locked, lockedConstraints, hashes, lockSatisfies}], providerConfigs:[names], problems:[text]}]}",
  example: 'await scripts.run("providers", { path: "terraform/roots/app" })',
};

export default async function ({ terraform }, { path } = {}) {
  const ver = await terraform.version();
  const picked = path ? [terraform.folder(path)] : terraform.repo().filter((f) => f.kind === "root");
  const roots = picked.map((f) => {
    const reach = terraform.closure(f.path);
    const byName = {};
    const req = [];
    const configs = [];
    for (const x of reach) {
      if (x.requiredVersion) req.push({ constraint: x.requiredVersion, from: x.path });
      for (const p of x.providers) configs.push(p.address);
      for (const [name, r] of Object.entries(x.requiredProviders)) {
        const e = (byName[r.source] ??= { name, source: r.source, constraints: [] });
        if (r.version) e.constraints.push({ version: r.version, from: x.path, file: r.file, line: r.line });
      }
    }
    const lock = terraform.lock(f.path);
    const problems = [];
    const providers = Object.values(byName).map((e) => {
      const l = lock?.find((x) => x.source === e.source) ?? null;
      const checks = l?.version ? e.constraints.map((c) => terraform.satisfies(l.version, c.version)) : [];
      const lockSatisfies = !l ? null : checks.every((x) => x === true) ? true : checks.includes(false) ? false : null;
      if (l && lockSatisfies === false) problems.push(`${e.source} is locked at ${l.version}, which does not satisfy ${e.constraints.filter((c, i) => checks[i] === false).map((c) => `${c.version} (${c.from})`).join(", ")}`);
      if (lock && !l) problems.push(`${e.source} is required but not in the lock file`);
      return { name: e.name, source: e.source, constraints: e.constraints, locked: l?.version ?? null, lockedConstraints: l?.constraints ?? null, hashes: l?.hashes ?? null, lockSatisfies };
    });
    if (lock) for (const l of lock) if (!byName[l.source]) problems.push(`${l.source} is in the lock file but no required_providers names it`);
    if (!lock && f.kind === "root") problems.push("no .terraform.lock.hcl in this folder");
    const installedSatisfies = ver.version && req.length ? req.map((r) => terraform.satisfies(ver.version, r.constraint)).every((x) => x !== false) : null;
    if (installedSatisfies === false) problems.push(`installed ${ver.bin} ${ver.version} does not satisfy ${req.map((r) => r.constraint).join(", ")}`);
    const grouped = [...req.reduce((m, r) => m.set(r.constraint, [...(m.get(r.constraint) ?? []), r.from]), new Map())].map(([constraint, from]) => ({ constraint, from }));
    return { path: f.path, kind: f.kind, requiredVersion: grouped, installedSatisfies, backend: f.backend ? { type: f.backend.type, partial: f.backend.partial } : null, lockFile: !!lock, providers, providerConfigs: [...new Set(configs)], problems };
  });
  return { terraform: { bin: ver.bin, installed: ver.version, platform: ver.platform }, roots };
}

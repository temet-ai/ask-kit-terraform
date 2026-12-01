export const meta = {
  purpose:
    "Where something is defined and what uses it, from the .tf files alone: a resource or data source by type (aws_s3_bucket), name or address (aws_s3_bucket.logs, data.aws_caller_identity.current); a module call (module.pet); a module folder (modules/private-bucket, private-bucket) with every module block that calls it; a variable, local or output (var.x, local.x). Gives file:line for each, and for an exact address the places in the same folder that mention it.",
  params: { query: "a type, name, address, module.<name>, var.<name>, local.<name> or a module folder name", from: "limit the search to a folder (default: the whole repository)", max: "most rows per list (default 40)" },
  returns:
    "{query, definitions:[{kind, address, path, file, line, ...}], moduleFolders:[{path, usedBy:[{from, name, file, line}]}], calls:[{name, in, file, line, source, target}], references:[{path, file, line, in, attribute}], counts}",
  example: 'await scripts.run("find", { query: "aws_s3_bucket.logs" })',
};

export default async function ({ terraform }, { query, from, max = 40 } = {}) {
  if (!query) throw new Error("find needs query");
  let q = String(query).trim().replace(/^module:/, "module.").replace(/^data:/, "data.");
  const folders = terraform.repo({ from });
  const definitions = [];
  const calls = [];
  const targets = []; // [folder, address] for references
  const here = (f, o) => ({ path: f.path, file: o.file, line: o.line });
  const bare = q.replace(/^(var|local|module|output|data)\./, "");
  for (const f of folders) {
    for (const r of f.resources) {
      if (r.address === q || r.type === q || (!q.includes(".") && r.name === q)) {
        definitions.push({ kind: "resource", address: r.address, type: r.type, ...here(f, r), ...(r.multiple ? { multiple: r.multiple } : {}) });
        if (r.address === q) targets.push([f, r.address]);
      }
    }
    for (const r of f.data) {
      if (r.address === q || r.type === q || `data.${r.type}.${r.name}` === q || r.address === `data.${q}` || (!q.includes(".") && r.name === q)) {
        definitions.push({ kind: "data", address: r.address, type: r.type, ...here(f, r) });
        if (r.address === q || r.address === `data.${q}`) targets.push([f, r.address]);
      }
    }
    for (const m of f.modules) {
      if (m.address === q || m.name === q || (q.startsWith("module.") && m.address === q)) {
        definitions.push({ kind: "module call", address: m.address, source: m.source, ...(m.target ? { target: m.target } : {}), ...here(f, m) });
        targets.push([f, m.address]);
      }
      if (m.target && (m.target === q || m.target.endsWith("/" + q))) calls.push({ name: m.name, in: f.path, ...here(f, m), source: m.source, target: m.target });
    }
    for (const v of f.variables) if (q === `var.${v.name}`) { definitions.push({ kind: "variable", address: `var.${v.name}`, required: v.required, ...here(f, v) }); targets.push([f, `var.${v.name}`]); }
    for (const v of f.locals) if (q === `local.${v.name}`) { definitions.push({ kind: "local", address: `local.${v.name}`, ...here(f, v) }); targets.push([f, `local.${v.name}`]); }
    for (const o of f.outputs) if (q === `output.${o.name}`) definitions.push({ kind: "output", address: `output.${o.name}`, sensitive: o.sensitive, ...here(f, o) });
  }
  // A bare name that is no resource: a variable or output of that name, then a module folder.
  if (!definitions.length && !q.includes(".")) {
    for (const f of folders) {
      for (const v of f.variables) if (v.name === q) definitions.push({ kind: "variable", address: `var.${v.name}`, required: v.required, ...here(f, v) });
      for (const o of f.outputs) if (o.name === q) definitions.push({ kind: "output", address: `output.${o.name}`, sensitive: o.sensitive, ...here(f, o) });
    }
  }
  const moduleFolders = folders
    .filter((f) => f.path === q || f.path.endsWith("/" + q) || (q.startsWith("module.") && f.path.endsWith("/" + bare)))
    .map((f) => ({ path: f.path, kind: f.kind, usedBy: f.usedBy }));
  for (const mf of moduleFolders) for (const u of mf.usedBy) if (!calls.some((c) => c.in === u.from && c.name === u.name)) calls.push({ name: u.name, in: u.from, path: u.from, file: u.file, line: u.line, target: mf.path });
  const references = [];
  for (const [f, addr] of targets) references.push(...terraform.references(f, addr));
  const cut = (a) => a.slice(0, max);
  return {
    query: q,
    definitions: cut(definitions),
    moduleFolders: cut(moduleFolders),
    calls: cut(calls),
    references: cut(references),
    counts: { definitions: definitions.length, moduleFolders: moduleFolders.length, calls: calls.length, references: references.length },
    ...(definitions.length + moduleFolders.length === 0 ? { note: `nothing named ${q} in the .tf files${from ? " under " + from : ""}; resources made by a dynamic block, for_each over a module or a .tf.json file are not seen by this static search` } : {}),
  };
}

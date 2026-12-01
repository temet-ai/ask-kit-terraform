export const meta = {
  purpose:
    "Which roots and modules a Terraform repository has, and what each creates: resources (counted by type), data sources, module calls with where they point, variables, outputs, backend and who calls each module. Static: no init, no credentials, no Terraform binary needed. A root also lists what it creates through the local modules it calls (`reaches`). `detail: true` lists every resource and data source with file:line.",
  params: { from: "a folder to look under (default: the whole repository)", detail: "true: list every resource and data source with file:line (default false)" },
  returns:
    "{workdir, counts:{roots, modules, tests, examples}, roots:[Folder], modules:[Folder], other:[Folder]} where Folder = {path, kind, files, backend:{type, partial}|null, resources:n, resourceTypes:{type:n}, dataSources:n, dataTypes, moduleCalls:[{name, source, target, file, line}], variables:{total, required:[names]}, outputs:[names], usedBy:[{from, name}], reaches?:{resources:n, byType} (roots), parseNotes, resourceList?, dataList?}",
  example: 'await scripts.run("layout", { detail: false })',
};

export default async function ({ terraform }, { from, detail = false } = {}) {
  const folders = terraform.repo({ from });
  const row = (f) => {
    const out = {
      path: f.path,
      kind: f.kind,
      files: f.files.length,
      backend: f.backend ? { type: f.backend.type, partial: f.backend.partial } : f.cloud ? { type: "cloud" } : null,
      resources: f.resources.length,
      resourceTypes: terraform.countBy(f.resources),
      dataSources: f.data.length,
      dataTypes: terraform.countBy(f.data),
      moduleCalls: f.modules.map((m) => ({ name: m.name, source: m.source, ...(m.target ? { target: m.target } : {}), ...(m.version ? { version: m.version } : {}), file: m.file, line: m.line })),
      variables: { total: f.variables.length, required: f.variables.filter((v) => v.required).map((v) => v.name) },
      outputs: f.outputs.map((o) => o.name),
      usedBy: f.usedBy.map((u) => ({ from: u.from, name: u.name })),
    };
    if (f.tests.length) out.tests = f.tests;
    if (f.parseNotes.length) out.parseNotes = f.parseNotes;
    if (f.kind === "root") {
      const reach = terraform.closure(f.path);
      const rs = reach.flatMap((x) => x.resources);
      const ds = reach.flatMap((x) => x.data);
      out.reaches = { folders: reach.length, resources: rs.length, byType: terraform.countBy(rs), dataSources: ds.length, dataByType: terraform.countBy(ds) };
    }
    if (detail) {
      out.resourceList = f.resources.map((r) => ({ address: r.address, file: r.file, line: r.line, ...(r.multiple ? { multiple: r.multiple } : {}) }));
      out.dataList = f.data.map((r) => ({ address: r.address, file: r.file, line: r.line }));
    }
    return out;
  };
  const by = (k) => folders.filter((f) => f.kind === k).map(row);
  const roots = by("root");
  const modules = by("module");
  const other = [...by("test"), ...by("example")];
  return { workdir: terraform.workdir, counts: { roots: roots.length, modules: modules.length, tests: by("test").length, examples: by("example").length }, roots, modules, other };
}

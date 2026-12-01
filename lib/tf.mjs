// Static reading of a Terraform repository: folders, blocks, variables, outputs, providers,
// lock files. Pure functions over files; nothing here runs Terraform or touches the network.
import fs from "node:fs";
import path from "node:path";
import { parseHcl, objectAttrs, literal } from "./hcl.mjs";

const SKIP_DIRS = new Set([".git", ".terraform", "node_modules", ".venv", "venv", "__pycache__", ".hg", ".svn", ".idea", ".vscode"]);
const META = new Set(["count", "for_each", "provider", "depends_on", "lifecycle", "providers", "source", "version"]);
const SECRET_NAME = /(^|_)(token|secret|password|passwd|private_key|api_key|apikey|client_secret|access_key)(_|$)/i;

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const trunc = (s, n) => (s == null ? s : String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s));
const attrOf = (items, name) => items.find((x) => x.kind === "attr" && x.name === name);
const blocksOf = (items, type) => items.filter((x) => x.kind === "block" && x.type === type);

/** Text of a description or similar: a plain string or a heredoc, on one line. */
export function textOf(expr, max = 200) {
  if (expr == null) return null;
  const lit = literal(expr);
  let t = lit ?? String(expr);
  const h = /^<<-?[A-Za-z_]\w*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*[A-Za-z_]\w*$/.exec(t.trim());
  if (h) t = h[1];
  return trunc(t.replace(/\s+/g, " ").trim(), max);
}

const EXPR_ATTR_DEPTH = 6;
/** Every attribute below a list of items, with the block path it sits in. */
function* walkAttrs(items, within, depth = 0) {
  for (const it of items) {
    if (it.kind === "attr") yield { name: it.name, expr: it.expr, line: it.line, within };
    else if (depth < EXPR_ATTR_DEPTH) yield* walkAttrs(it.items, within, depth + 1);
  }
}

/** Read the .tf files of one folder. Returns null when the folder holds none. */
export function readFolder(dir, { workdir = dir } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const tfFiles = names.filter((f) => f.endsWith(".tf")).sort();
  const jsonFiles = names.filter((f) => f.endsWith(".tf.json")).sort();
  if (!tfFiles.length && !jsonFiles.length) return null;
  const rel = (p) => path.relative(workdir, p) || ".";
  const info = {
    dir,
    path: rel(dir),
    files: tfFiles,
    jsonFiles,
    tests: names.filter((f) => f.endsWith(".tftest.hcl") || f.endsWith(".tftest.json")).sort(),
    resources: [],
    data: [],
    modules: [],
    variables: [],
    outputs: [],
    providers: [],
    locals: [],
    requiredVersion: null,
    requiredProviders: {},
    backend: null,
    cloud: null,
    moved: 0,
    imports: 0,
    checks: 0,
    parseNotes: [],
  };
  // The expressions, kept for `references` but left out of the JSON a script returns.
  Object.defineProperty(info, "exprs", { value: [], enumerable: false });
  for (const f of tfFiles) {
    let src;
    try {
      src = fs.readFileSync(path.join(dir, f), "utf8");
    } catch (e) {
      info.parseNotes.push(`${f}: ${e.message}`);
      continue;
    }
    const items = parseHcl(src);
    const fp = info.path === "." ? f : path.join(info.path, f);
    for (const b of items) {
      if (b.kind !== "block") continue;
      const where = { file: fp, line: b.line };
      const meta = (extra) => ({ ...extra, ...where });
      for (const a of walkAttrs(b.items, `${b.type}${b.labels.length ? "." + b.labels.join(".") : ""}`)) info.exprs.push({ file: fp, ...a });
      switch (b.type) {
        case "resource":
        case "data": {
          const [type, name] = b.labels;
          if (!type || !name) break;
          const rec = meta({
            kind: b.type,
            type,
            name,
            address: b.type === "data" ? `data.${type}.${name}` : `${type}.${name}`,
            multiple: attrOf(b.items, "count") ? "count" : attrOf(b.items, "for_each") ? "for_each" : null,
            provider: attrOf(b.items, "provider")?.expr ?? null,
          });
          (b.type === "data" ? info.data : info.resources).push(rec);
          break;
        }
        case "module": {
          const name = b.labels[0];
          const source = literal(attrOf(b.items, "source")?.expr) ?? attrOf(b.items, "source")?.expr ?? null;
          info.modules.push(
            meta({
              name,
              address: `module.${name}`,
              source,
              version: literal(attrOf(b.items, "version")?.expr),
              multiple: attrOf(b.items, "count") ? "count" : attrOf(b.items, "for_each") ? "for_each" : null,
              inputs: b.items.filter((x) => x.kind === "attr" && !META.has(x.name)).map((x) => x.name),
            }),
          );
          break;
        }
        case "variable": {
          const def = attrOf(b.items, "default");
          const sens = literal(attrOf(b.items, "sensitive")?.expr) === "true";
          info.variables.push(
            clean(meta({
              name: b.labels[0],
              type: attrOf(b.items, "type")?.expr?.replace(/\s+/g, " ") ?? null,
              hasDefault: !!def,
              required: !def,
              default: def ? (sens || SECRET_NAME.test(b.labels[0]) ? "***" : trunc(def.expr.replace(/\s+/g, " "), 160)) : undefined,
              sensitive: sens,
              nullable: literal(attrOf(b.items, "nullable")?.expr) === "false" ? false : undefined,
              validations: blocksOf(b.items, "validation").length,
              description: textOf(attrOf(b.items, "description")?.expr),
            })),
          );
          break;
        }
        case "output":
          info.outputs.push(
            clean(meta({
              name: b.labels[0],
              sensitive: literal(attrOf(b.items, "sensitive")?.expr) === "true",
              description: textOf(attrOf(b.items, "description")?.expr),
              value: trunc(attrOf(b.items, "value")?.expr?.replace(/\s+/g, " "), 120) ?? null,
              dependsOn: attrOf(b.items, "depends_on") ? true : undefined,
            })),
          );
          break;
        case "provider": {
          info.providers.push(meta({ name: b.labels[0], alias: literal(attrOf(b.items, "alias")?.expr), address: b.labels[0] + (attrOf(b.items, "alias") ? `.${literal(attrOf(b.items, "alias").expr)}` : "") }));
          break;
        }
        case "locals":
          for (const a of b.items) if (a.kind === "attr") info.locals.push({ name: a.name, file: fp, line: a.line });
          break;
        case "moved":
          info.moved++;
          break;
        case "import":
          info.imports++;
          break;
        case "check":
          info.checks++;
          break;
        case "terraform": {
          const rv = literal(attrOf(b.items, "required_version")?.expr);
          if (rv) info.requiredVersion = rv;
          for (const rp of blocksOf(b.items, "required_providers"))
            for (const a of rp.items) {
              if (a.kind !== "attr") continue;
              const o = objectAttrs(a.expr);
              const legacy = literal(a.expr);
              info.requiredProviders[a.name] = { source: literal(o.source) ?? (legacy ? `hashicorp/${a.name}` : `hashicorp/${a.name}`), version: legacy ?? literal(o.version), file: fp, line: a.line };
            }
          for (const be of blocksOf(b.items, "backend")) info.backend = { type: be.labels[0], keys: be.items.filter((x) => x.kind === "attr").map((x) => x.name), partial: !be.items.some((x) => x.kind === "attr"), file: fp, line: be.line };
          for (const cl of blocksOf(b.items, "cloud")) info.cloud = { keys: cl.items.filter((x) => x.kind === "attr").map((x) => x.name), file: fp, line: cl.line };
          break;
        }
        default:
      }
    }
  }
  if (jsonFiles.length) info.parseNotes.push(`${jsonFiles.join(", ")}: .tf.json files are not read by the static scanner`);
  return info;
}

/** Walk a tree for folders with Terraform files. */
export function findFolders(root, { maxDepth = 8, max = 500 } = {}) {
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= max) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && (e.name.endsWith(".tf") || e.name.endsWith(".tf.json")))) out.push(dir);
    if (depth >= maxDepth) return;
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

const isLocal = (s) => typeof s === "string" && /^\.{1,2}(\/|$)/.test(s);
export function sourceKind(s) {
  if (s == null) return "unknown";
  if (isLocal(s)) return "local";
  if (/^(git::|git@|github\.com\/|bitbucket\.org\/|hg::)/.test(s)) return "git";
  if (/^(https?|s3|gcs):\/\//.test(s) || /^[\w.-]+\.(zip|tgz|tar\.gz)$/.test(s)) return "archive";
  if (/^[\w-]+\/[\w-]+\/[\w-]+$/.test(s) || /^[\w.-]+\/[\w-]+\/[\w-]+\/[\w-]+$/.test(s)) return "registry";
  return "other";
}

/** Scan a repository: every folder with Terraform files, classified as a root or a module. */
export function scanRepo(workdir, { from = workdir, maxDepth } = {}) {
  const dirs = findFolders(from, { maxDepth });
  const folders = new Map();
  for (const d of dirs) {
    const f = readFolder(d, { workdir });
    if (f) folders.set(path.resolve(d), f);
  }
  // Callers of each folder through local module sources.
  for (const f of folders.values()) {
    for (const m of f.modules) {
      m.kind = sourceKind(m.source);
      if (m.kind === "local") {
        const target = path.resolve(f.dir, m.source);
        m.target = path.relative(workdir, target) || ".";
        m.targetExists = folders.has(target);
        const t = folders.get(target);
        if (t) (t.usedBy ??= []).push({ from: f.path, name: m.name, file: m.file, line: m.line });
      }
    }
  }
  for (const f of folders.values()) {
    f.usedBy ??= [];
    const segs = f.path.split(path.sep);
    f.kind = f.usedBy.length ? "module" : segs.some((x) => x === "tests" || x === "test") ? "test" : segs.some((x) => /^examples?$/.test(x)) ? "example" : "root";
  }
  return folders;
}

/** Counts of {type: n}. */
export const countBy = (list, key = "type") => {
  const o = {};
  for (const x of list) o[x[key]] = (o[x[key]] ?? 0) + 1;
  return Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
};

/** The tfvars files Terraform loads on its own and the names they set. Values are never read out. */
export function readTfvars(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of names.sort()) {
    const auto = f === "terraform.tfvars" || f === "terraform.tfvars.json" || /\.auto\.tfvars(\.json)?$/.test(f);
    if (!auto && !/\.tfvars(\.json)?$/.test(f)) continue;
    let keys = [];
    try {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      if (f.endsWith(".json")) keys = Object.keys(JSON.parse(src));
      else keys = parseHcl(src).filter((x) => x.kind === "attr").map((x) => x.name);
    } catch (e) {
      keys = [];
    }
    out.push({ file: f, loadedAutomatically: auto, sets: keys });
  }
  return out;
}

/** .terraform.lock.hcl of a folder -> [{source, version, constraints, hashes}] or null. */
export function readLock(dir) {
  const p = path.join(dir, ".terraform.lock.hcl");
  let src;
  try {
    src = fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
  const out = [];
  for (const b of parseHcl(src)) {
    if (b.kind !== "block" || b.type !== "provider") continue;
    const hashes = attrOf(b.items, "hashes")?.expr ?? "";
    out.push({
      source: b.labels[0].replace(/^registry\.terraform\.io\//, ""),
      version: literal(attrOf(b.items, "version")?.expr),
      constraints: literal(attrOf(b.items, "constraints")?.expr),
      hashes: (hashes.match(/"/g) ?? []).length / 2,
      line: b.line,
    });
  }
  return out;
}

// ---- version constraints ----

const parseVer = (v) => {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([\w.]+))?/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0), m[4] ?? null, m[2] == null ? 1 : m[3] == null ? 2 : 3] : null;
};
const cmp = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};

/** Does version `v` satisfy a Terraform constraint string such as "~> 5.1, < 6"? null when the string cannot be read. */
export function satisfies(v, constraint) {
  const ver = parseVer(v);
  if (!ver) return null;
  for (const part of String(constraint ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(~>|>=|<=|!=|=|>|<)?\s*(.+)$/.exec(part);
    if (!m) return null;
    const op = m[1] ?? "=";
    const c = parseVer(m[2]);
    if (!c) return null;
    const r = cmp(ver, c);
    let ok;
    if (op === "=") ok = r === 0;
    else if (op === "!=") ok = r !== 0;
    else if (op === ">") ok = r > 0;
    else if (op === ">=") ok = r >= 0;
    else if (op === "<") ok = r < 0;
    else if (op === "<=") ok = r <= 0;
    else {
      // ~> allows the right-most given component to increase
      const given = c[4];
      const upper = given <= 1 ? [c[0] + 1, 0, 0] : given === 2 ? [c[0] + 1, 0, 0] : [c[0], c[1] + 1, 0];
      ok = r >= 0 && cmp(ver, upper) < 0;
    }
    if (!ok) return false;
  }
  return true;
}

/** Folders reached from a root through local module calls (the root included), in order. */
export function closure(folders, rootDir) {
  const seen = new Set();
  const order = [];
  const visit = (d) => {
    const key = path.resolve(d);
    if (seen.has(key) || !folders.has(key)) return;
    seen.add(key);
    const f = folders.get(key);
    order.push(f);
    for (const m of f.modules) if (m.kind === "local") visit(path.resolve(f.dir, m.source));
  };
  visit(rootDir);
  return order;
}

/** Every place an address, variable, local or module is named in an expression. */
export function references(f, target) {
  const esc = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w.-])${esc}(?![\\w-])`);
  return f.exprs.filter((e) => re.test(e.expr)).map((e) => ({ path: f.path, file: e.file, line: e.line, in: e.within, attribute: e.name }));
}

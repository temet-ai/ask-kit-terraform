// The check a pull request that changes Terraform must pass before it merges, as one call. It finds
// the roots and modules the branch changes (and the roots that call a changed module), copies the
// committed tree to a temporary folder, and runs on each: fmt, init without a backend, the lock file
// against the committed one, validate, test, the repository's own per-unit checks, tflint, Checkov and
// Trivy. Every cloud credential is removed from init, validate and test, so they cannot reach an
// account. What differs per repository (the program, the base branch, extra checks, the closing
// advice) is in the repository's .ask-kit/terraform.json; parameters override it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

export const CONFIG_FILE = ".ask-kit/terraform.json";
export const DEFAULTS = {
  base: "origin/main",
  bin: null,
  unitDirs: ["roots", "modules"],
  skipUnits: "/tests/fixtures/",
  eachUnit: [],
  once: [],
  trivySeverity: "HIGH,CRITICAL",
  parallel: 4,
  advice: "Fix these, or skip a Checkov or Trivy finding only where the risk is accepted, with the reason beside the skip.",
};
const KEYS = Object.keys(DEFAULTS);

// Credentials that would let init, validate or test reach a real account.
const UNSET = ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "DATABRICKS_HOST", "DATABRICKS_TOKEN", "DATABRICKS_CLIENT_ID", "DATABRICKS_CLIENT_SECRET", "DATABRICKS_ACCOUNT_ID", "ARM_CLIENT_SECRET", "ARM_ACCESS_KEY", "GOOGLE_CREDENTIALS", "GOOGLE_APPLICATION_CREDENTIALS"];
const NULL_FILES = { AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null", AWS_EC2_METADATA_DISABLED: "true", DATABRICKS_CONFIG_FILE: "/dev/null" };
const DROP = ["TF_LOG", "TF_LOG_PATH", "TF_LOG_CORE", "TF_LOG_PROVIDER", "TFLINT_LOG"];

export function offlineEnv(env = process.env) {
  const e = { ...env };
  for (const k of UNSET) delete e[k];
  return { ...e, ...NULL_FILES };
}

/** Run a program; stdout and stderr together in the order they came, as `cmd 2>&1` gives them. Never throws. */
export function runProgram(cmd, args, { cwd, env, timeoutMs = 900_000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out });
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ code: 127, out: `${cmd}: ${e.message}` });
    }
    const timer = setTimeout(() => {
      out += `\n${cmd} was stopped after ${Math.round(timeoutMs / 1000)} s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (c) => (out += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (out += c));
    child.on("error", (e) => {
      out += e.code === "ENOENT" ? `${cmd}: not installed or not on PATH` : e.message;
      finish(127);
    });
    child.on("close", (code, signal) => finish(code ?? (signal ? 137 : 1)));
  });
}

/**
 * The repository's settings: {file, values}, or {file, error} when the file is not valid JSON. A branch cut before the
 * file was added reads it from `base`, so it is checked with the repository's settings all the same.
 */
export function readConfig(root, base = DEFAULTS.base) {
  let file = CONFIG_FILE;
  let raw;
  try {
    raw = fs.readFileSync(path.join(root, CONFIG_FILE), "utf8");
  } catch {
    try {
      raw = execFileSync("git", ["-C", root, "show", `${base}:${CONFIG_FILE}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      file = `${CONFIG_FILE} on ${base}`;
    } catch {
      return { file: null, values: {} };
    }
  }
  try {
    const v = JSON.parse(raw);
    return { file, values: Object.fromEntries(Object.entries(v).filter(([k]) => KEYS.includes(k))) };
  } catch (e) {
    return { file, values: {}, error: `${file} is not valid JSON: ${e.message}` };
  }
}

/** The root or module a changed file belongs to: the folder under a `roots` or `modules` folder, else the file's folder (a tests folder counts as its parent). */
export function unitOf(file, unitDirs = DEFAULTS.unitDirs) {
  const m = new RegExp(`^((?:.*/)?(?:${unitDirs.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})/[^/]+)/`).exec(file);
  if (m) return m[1];
  return path.posix.dirname(file).replace(/\/tests$/, "");
}

/** The lines of a `test -json` run that say what failed: failing files and runs, errors with their place, the summary, and any line that is not JSON. */
export function testFailures(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    if (!line) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      j = { type: "raw", "@message": line };
    }
    const keep = j.type === "raw" || j.type === "test_summary" || (j.type === "test_file" && j.test_file?.status !== "pass") || (j.type === "test_run" && j.test_run?.status !== "pass") || j["@level"] === "error";
    if (!keep) continue;
    if (j.diagnostic) {
      const d = j.diagnostic;
      let s = `${j["@message"]}\n  ${d.detail ?? ""}`;
      if (d.range) s += `\n  on ${d.range.filename} line ${d.range.start?.line}${j["@testrun"] ? `, in run "${j["@testrun"]}"` : ""}`;
      out.push(s);
    } else out.push(String(j["@message"]));
  }
  return out.join("\n");
}

const limiter = (n) => {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => (queue.push({ fn, resolve, reject }), next()));
};

const fill = (args, vars) => args.map((a) => String(a).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));

/**
 * Run the check. o: workdir (any folder in the repository), bin, base, parallel and the other DEFAULTS keys
 * (each overrides the repository's file), run (a stand-in for runProgram, for tests), git (likewise for git).
 * Returns {ok, base, bin, settings, units, failed:[label], text}.
 */
export async function gate(o = {}) {
  const run = o.run ?? runProgram;
  const git = o.git ?? ((args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 << 20 }));
  const top = git(["rev-parse", "--show-toplevel"], path.resolve(o.workdir ?? process.cwd())).trim();
  const conf = readConfig(top, o.base ?? DEFAULTS.base);
  const given = Object.fromEntries(Object.entries(o).filter(([k, v]) => KEYS.includes(k) && v != null));
  const c = { ...DEFAULTS, ...conf.values, ...given };
  const bin = c.bin || o.defaultBin || "tofu";
  const lines = [];
  const result = (ok, units, failed) => ({ ok, base: c.base, bin, settings: conf.file, units, failed, text: lines.join("\n") });
  if (conf.error) {
    lines.push(conf.error);
    return result(false, [], ["settings"]);
  }

  const changed = git(["diff", "--name-only", `${c.base}...HEAD`], top).split("\n").filter(Boolean);
  if (!changed.length) {
    lines.push("The pull request changes nothing.");
    return result(false, [], ["nothing changed"]);
  }
  let units = new Set(changed.filter((f) => /\.(tf|tfvars|hcl)$/.test(f)).map((f) => unitOf(f, c.unitDirs)));
  // A changed module brings in every unit whose code calls it.
  const tfFiles = git(["ls-files", "-co", "--exclude-standard", "--", "*.tf"], top).split("\n").filter(Boolean);
  for (const m of [...units].filter((u) => u.split("/").includes("modules"))) {
    const name = path.posix.basename(m);
    const calls = new RegExp(`source\\s*=\\s*"[^"]*modules/${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
    for (const f of tfFiles) {
      let t;
      try {
        t = fs.readFileSync(path.join(top, f), "utf8");
      } catch {
        continue;
      }
      if (calls.test(t)) units.add(unitOf(f, c.unitDirs));
    }
  }
  units = [...units].filter((u) => fs.existsSync(path.join(top, u)) && fs.statSync(path.join(top, u)).isDirectory() && !(c.skipUnits && `${u}/`.includes(c.skipUnits))).sort();
  if (!units.length) {
    lines.push("No Terraform changed; this check has nothing to run.");
    return result(true, [], []);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-terraform-gate-"));
  const results = fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-terraform-tests-"));
  try {
    const archive = execFileSync("git", ["archive", "HEAD"], { cwd: top, maxBuffer: 1 << 30 });
    execFileSync("tar", ["-x", "-C", tmp], { input: archive });
    const env = { ...process.env };
    for (const k of DROP) delete env[k];
    env.TF_PLUGIN_CACHE_DIR = env.TF_PLUGIN_CACHE_DIR || path.join(os.homedir(), ".cache", bin === "tofu" ? "opentofu" : "terraform", "plugins");
    fs.mkdirSync(env.TF_PLUGIN_CACHE_DIR, { recursive: true });
    const offline = offlineEnv(env);
    const failed = [];
    const step = async (buf, label, cmd, args, { off = false } = {}) => {
      const r = await run(cmd, args, { cwd: tmp, env: off ? offline : env });
      if (r.code !== 0) {
        buf.push(`\n== ${label}: failed\n${r.out.replace(/\n+$/, "")}`);
        failed.push(label);
      }
      return r;
    };

    const head = [];
    const tflintConfig = fs.existsSync(path.join(tmp, ".tflint.hcl")) ? [`--config=${path.join(tmp, ".tflint.hcl")}`] : [];
    if (tflintConfig.length) await step(head, "tflint --init", "tflint", ["--init", ...tflintConfig]);
    const checkovConfig = fs.existsSync(path.join(tmp, ".checkov.yaml")) ? [`--config-file=${path.join(tmp, ".checkov.yaml")}`] : [];
    const trivyIgnore = fs.existsSync(path.join(tmp, ".trivyignore")) ? [`--ignorefile=${path.join(tmp, ".trivyignore")}`] : [];
    lines.push(...head);

    // Init alone, one unit at a time: providers install into one shared cache, which is not safe for two inits at once.
    const bufs = new Map(units.map((u) => [u, [`Checking ${u}`]]));
    const fmtDone = new Map();
    for (const u of units) {
      const buf = bufs.get(u);
      fmtDone.set(u, await step(buf, `${u}: ${bin} fmt -check`, bin, ["fmt", "-check", "-recursive", "-diff", "-no-color", u]));
      await step(buf, `${u}: ${bin} init`, bin, [`-chdir=${u}`, "init", "-backend=false", "-input=false", "-no-color"], { off: true });
    }
    // The rest of each unit, several units at a time; Trivy one at a time, since its runs share a cache lock.
    const limit = limiter(Math.max(1, Number(c.parallel) || 1));
    const trivyLock = limiter(1);
    await Promise.all(
      units.map((u) =>
        limit(async () => {
          const buf = bufs.get(u);
          const lock = `${u}/.terraform.lock.hcl`;
          let committed = null;
          try {
            committed = git(["show", `HEAD:${lock}`], top);
          } catch {}
          if (committed != null) {
            let now = null;
            try {
              now = fs.readFileSync(path.join(tmp, lock), "utf8");
            } catch {}
            if (now !== committed) {
              buf.push(`\n== ${u}: lock file out of date\nRun ${bin} init in ${u} and commit its .terraform.lock.hcl.`);
              failed.push(`${u}: .terraform.lock.hcl out of date`);
            }
          }
          await step(buf, `${u}: ${bin} validate`, bin, [`-chdir=${u}`, "validate", "-no-color"], { off: true });
          const json = path.join(results, `${u.replace(/\//g, "_")}.json`);
          const t = await run(bin, [`-chdir=${u}`, "test", "-no-color", "-json", "-verbose"], { cwd: tmp, env: offline });
          fs.writeFileSync(json, t.out);
          if (t.code !== 0) {
            buf.push(`\n== ${u}: ${bin} test: failed\n${testFailures(t.out)}`);
            failed.push(`${u}: ${bin} test`);
          }
          for (const x of [].concat(c.eachUnit)) await step(buf, `${u}: ${x.label}`, x.run[0], fill(x.run.slice(1), { unit: u, test_json: json }));
          await step(buf, `${u}: tflint`, "tflint", [`--chdir=${u}`, "--no-color", ...tflintConfig]);
          await step(buf, `${u}: checkov`, "checkov", ["-d", u, "--framework", "terraform", "--quiet", "--compact", "--skip-download", ...checkovConfig]);
          await trivyLock(() => step(buf, `${u}: trivy`, "trivy", ["config", "--quiet", "--exit-code", "1", "--severity", c.trivySeverity, ...trivyIgnore, u]));
        }),
      ),
    );
    for (const u of units) lines.push(...bufs.get(u));
    const tail = [];
    for (const x of [].concat(c.once)) await step(tail, x.label, x.run[0], x.run.slice(1));
    lines.push(...tail);

    // Failures in the order the units are listed, as a one-at-a-time run would give them.
    const order = (label) => {
      const i = units.findIndex((u) => label.startsWith(`${u}: `));
      return i < 0 ? (label === "tflint --init" ? -1 : units.length) : i;
    };
    const sorted = failed.map((l, i) => [l, i]).sort((a, b) => order(a[0]) - order(b[0]) || a[1] - b[1]).map(([l]) => l);
    if (sorted.length) {
      lines.push(`\nFailed:\n${sorted.map((l) => `- ${l}`).join("\n")}`, c.advice);
      return result(false, units, sorted);
    }
    lines.push("All checks passed on:", ...units);
    return result(true, units, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(results, { recursive: true, force: true });
  }
}

// A client for Terraform (or OpenTofu) and its checks: the static shape of a repository (no init),
// fmt, validate, tflint, Checkov, plan, state and outputs. It reads and, when the caller asked for
// a change, acts (apply, destroy, import, state edits, taint, workspaces, an init that rewrites
// the lock file): whatever the CLI can do with the user's credentials.
//
// Three checks. A call that changes anything (infrastructure, state, the lock file, files in the
// repository) needs `act` (the caller asked for a change); answers go to a cloud model, so output
// never carries a credential (sensitive values, token shapes, URL passwords and key=value secrets
// are masked, the raw state is not returned); and what never ends or waits for a person (login,
// console, a prompt) is refused.
//
// Nothing is written into the repository by a read: every command runs with TF_DATA_DIR in the
// kit's state folder, init is read-only (-lockfile=readonly), a plan file goes to the state folder,
// and Checkov runs from the state folder.
import { gate } from "./lib/gate.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepo, readTfvars, readLock, satisfies, closure, references, countBy } from "./lib/tf.mjs";

const deny = (why) => {
  throw new Error(`not allowed: ${why}`);
};
const notInThisAsk = (what) => {
  throw new Error(`not in this ask: ${what} changes things, and the caller did not ask for a change (act: true), so nothing was done. Answer what you can, and say that this needs \`ask\` with act: true. Do not look for another way to do it.`);
};

const flag = (rest, ...names) => rest.some((x) => names.some((n) => x === n || x.startsWith(n + "=")));
const valueOf = (rest, ...names) => {
  for (let i = 0; i < rest.length; i++)
    for (const n of names) {
      if (rest[i] === n) return rest[i + 1];
      if (rest[i].startsWith(n + "=")) return rest[i].slice(n.length + 1);
    }
  return undefined;
};

// ---- which terraform commands read and which change ----

// Commands that take -input and would otherwise be able to ask a question.
const TAKES_INPUT = new Set(["init", "plan", "apply", "destroy", "import", "refresh"]);
const TRUE_INPUT = /^-{1,2}input(=(true|1|t|yes))?$/i;

/**
 * Sort `terraform <args>` into what it is and whether it changes anything. Throws for what is never
 * allowed. Returns {sub, rest, chdir, changing}.
 */
export function classifyTf(args) {
  const a = args.map(String);
  let chdir = null;
  while (a.length && a[0].startsWith("-")) {
    if (/^-chdir=/.test(a[0])) chdir = a.shift().slice(7);
    else if (["-version", "-v", "--version", "-help", "-h", "--help"].includes(a[0])) return { sub: "version", rest: [], chdir, changing: false };
    else if (/^-(un)?install-autocomplete$/.test(a[0])) deny("it edits the shell's startup files");
    else deny(`unknown global option ${a[0]}`);
  }
  const sub = a[0];
  const rest = a.slice(1);
  if (!sub) deny("no terraform subcommand");
  if (rest.some((x) => TRUE_INPUT.test(x))) deny("-input=true can wait for a person to type; there is nobody to answer, so every command runs with -input=false");
  const s2 = rest.find((x) => !x.startsWith("-"));
  let changing;
  switch (sub) {
    case "login":
    case "logout":
      deny(`terraform ${sub} opens a browser and stores a credential; the person runs it`);
      break;
    case "console":
      deny("terraform console is interactive and never ends");
      break;
    case "version":
    case "validate":
    case "graph":
    case "show":
    case "output":
    case "metadata":
    case "plan":
      changing = sub === "plan" && flag(rest, "-generate-config-out");
      break;
    case "providers":
      changing = ["lock", "mirror"].includes(s2);
      break;
    case "workspace":
      changing = !["list", "show"].includes(s2);
      break;
    case "state":
      if (s2 === "pull") deny("terraform state pull prints the raw state, which holds secrets in clear; use `show -json` (sensitive values masked) or the state helper");
      changing = !["list", "show"].includes(s2);
      break;
    case "fmt":
      if (rest.includes("-")) deny("terraform fmt - reads standard input and waits");
      changing = !(flag(rest, "-check") || valueOf(rest, "-write") === "false");
      break;
    case "init":
      // Read only with -lockfile=readonly (providers install into the state folder, the lock file is verified, not written).
      // Without it init writes .terraform.lock.hcl into the repository.
      changing = flag(rest, "-upgrade", "-migrate-state", "-force-copy", "-from-module") || valueOf(rest, "-lockfile") !== "readonly";
      break;
    default:
      // apply, destroy, import, refresh, taint, untaint, force-unlock, get, test, and anything not known
      changing = true;
  }
  return { sub, rest, chdir, changing: !!changing };
}

/** The same for the two companion tools. */
export function classifyTool(name, args) {
  const a = args.map(String);
  if (name === "tflint") {
    if (flag(a, "--langserver")) deny("tflint --langserver never ends");
    return { changing: flag(a, "--fix") };
  }
  if (name === "checkov") {
    if (flag(a, "--bc-api-key", "--prisma-api-url", "--repo-id", "--branch")) deny("it sends results to a cloud service");
    const out = (valueOf(a, "-o", "--output") ?? "").toLowerCase();
    const download = valueOf(a, "--download-external-modules");
    return {
      changing: flag(a, "--create-baseline", "--output-file-path", "--create-config", "--external-modules-download-path") || /sarif|csv/.test(out) || /^(true|1)$/i.test(download ?? ""),
    };
  }
  deny(`${name} is not a tool this kit runs`);
}

// ---- masking: what reaches the model never carries a credential ----

const MASKS = [
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA***"],
  [/\bASIA[0-9A-Z]{16}\b/g, "ASIA***"],
  [/\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, "gh***"],
  [/\bglpat-[A-Za-z0-9_-]{8,}/g, "glpat-***"],
  [/\bdapi[0-9a-f]{32}\b/g, "dapi***"],
  [/\bdose[0-9a-f]{32}\b/g, "dose***"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "xox***"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "sk-***"],
  [/\b[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{20,}/g, "***.atlasv1.***"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "eyJ***"],
  [/((?:PRIVATE|JOB|DEPLOY)-TOKEN|Authorization|Proxy-Authorization|Cookie)(\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+/gi, "$1$2***"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+(?::[^\s/@'"]*)?@/gi, "$1***@"],
  [/("(?:[\w-]*(?:token|secret|password|passwd|private_key|api_key)[\w-]*)"\s*:\s*")[^"]+(")/gi, "$1***$2"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "-----BEGIN PRIVATE KEY----- *** -----"],
];
// NAME=value, NAME: value and HCL `name = "value"` where the name says it is a secret.
const ASSIGN = /(\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)[A-Za-z0-9_]*\b"?)(\s*[=:]\s*)(?![*{\[(])("[^"]*"|'[^']*'|[^\s"',]+)/gi;

const ENV_SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)/i;
const envSecrets = () =>
  Object.entries(process.env)
    .filter(([k, v]) => ENV_SECRET_NAME.test(k) && v && v.length >= 12 && !/^[\d\s.,:/-]+$/.test(v) && !/^(true|false)$/i.test(v) && !/[\\/]/.test(v.slice(0, 1)) && !/_(FILE|PATH|DIR|URL)$/i.test(k))
    .map(([, v]) => v);

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function mask(s) {
  let t = String(s ?? "").replace(ANSI, "").replace(/^[╷╵]\s*\n?/gm, "").replace(/^│ ?/gm, "");
  for (const v of envSecrets()) t = t.split(v).join("***");
  for (const [re, to] of MASKS) t = t.replace(re, to);
  return t.replace(ASSIGN, "$1$2***");
}

const SECRET_KEY = /(^|_)(token|secret|password|passwd|private_key|api_key|apikey|secret_key|secret_access_key|client_secret|sas_token|connection_string)(_|$)/i;

/** A JSON text with credential-looking values masked, or the text masked as plain text when it is not JSON. */
export function maskJsonText(t) {
  try {
    return JSON.stringify(redact(JSON.parse(t)));
  } catch {
    return mask(t);
  }
}

/** Mask credential-looking values in parsed JSON. */
export function redact(x, key) {
  if (Array.isArray(x)) return x.map((v) => redact(v, key));
  if (x && typeof x === "object") {
    const o = {};
    for (const [k, v] of Object.entries(x)) {
      if (SECRET_KEY.test(k) && typeof v === "string" && v) o[k] = "***";
      else if (SECRET_KEY.test(k) && v && typeof v === "object" && typeof v.constant_value === "string") o[k] = { ...redact(v, k), constant_value: "***" };
      else o[k] = redact(v, k);
    }
    return o;
  }
  return typeof x === "string" ? mask(x) : x;
}

/** value with every spot the parallel `sens` tree marks (true) replaced by "***". */
export function maskBy(v, sens) {
  if (sens === true) return "***";
  if (!sens || typeof sens !== "object" || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x, i) => maskBy(x, sens[i]));
  const o = {};
  for (const k of Object.keys(v)) o[k] = maskBy(v[k], sens[k]);
  return o;
}

function maskModule(m) {
  if (!m) return m;
  const o = { ...m };
  if (m.resources) o.resources = m.resources.map((r) => ({ ...r, values: maskBy(r.values, r.sensitive_values), ...(r.sensitive_values ? { sensitive_values: undefined } : {}) }));
  if (m.child_modules) o.child_modules = m.child_modules.map(maskModule);
  return o;
}
const maskValues = (v) => (v ? { ...v, root_module: maskModule(v.root_module), ...(v.outputs ? { outputs: Object.fromEntries(Object.entries(v.outputs).map(([k, x]) => [k, x?.sensitive ? { ...x, value: "***" } : x])) } : {}) } : v);

/** `terraform show -json` of a state or a plan with every sensitive value replaced, then key-name masking on top. */
export function maskShow(j) {
  if (!j || typeof j !== "object") return j;
  const o = { ...j };
  if (j.values) o.values = maskValues(j.values);
  if (j.planned_values) o.planned_values = maskValues(j.planned_values);
  if (j.prior_state?.values) o.prior_state = { ...j.prior_state, values: maskValues(j.prior_state.values) };
  if (j.resource_changes)
    o.resource_changes = j.resource_changes.map((rc) => {
      const c = rc.change ?? {};
      return { ...rc, change: { ...c, before: maskBy(c.before, c.before_sensitive), after: maskBy(c.after, c.after_sensitive), before_sensitive: undefined, after_sensitive: undefined } };
    });
  if (j.output_changes) o.output_changes = Object.fromEntries(Object.entries(j.output_changes).map(([k, c]) => [k, c?.sensitive ? { ...c, before: "***", after: "***" } : c]));
  if (j.variables) {
    const decl = j.configuration?.root_module?.variables ?? {};
    o.variables = Object.fromEntries(Object.entries(j.variables).map(([k, v]) => [k, decl[k]?.sensitive ? { ...v, value: "***" } : v]));
  }
  return redact(o);
}

/** `terraform output -json` with sensitive outputs masked. */
export function maskOutputs(j) {
  return Object.fromEntries(Object.entries(j ?? {}).map(([k, v]) => [k, v?.sensitive ? { ...v, value: "***" } : { ...v, value: redact(v?.value) }]));
}

/** What a failed command says about itself, in a few kinds a caller can act on. */
export function diagnose(text) {
  const t = String(text ?? "");
  const missingVariables = [...t.matchAll(/(?:root module input variable|No value for required variable)[^"\n]*"([\w-]+)"/g)].map((m) => m[1]);
  if (missingVariables.length) return { problem: "variables", missingVariables: [...new Set(missingVariables)] };
  if (/does not match any of the checksums|doesn't match any of the checksums|lock file is read-only|Provider dependency changes detected|Inconsistent dependency lock file|locked provider .* does not match/i.test(t)) return { problem: "lockfile" };
  if (/No valid credential sources|Unable to locate credentials|SharedConfigProfileNotExist|failed to get shared config profile|ExpiredToken|token has expired|InvalidClientTokenId|SignatureDoesNotMatch|NoCredentialProviders|no EC2 IMDS role|could not find default credentials|failed to refresh cached credentials|Error acquiring the state lock.*(denied|credential)|AccessDenied|Unauthorized|SSO session|invalid_grant|AuthorizationFailed|401|credentials? (are |is )?(missing|invalid|expired|not)/i.test(t)) return { problem: "credentials" };
  if (/The "?[\w-]+"? (argument|attribute|value) .*(required|must not be empty|empty)|attribute .* is required by the backend|Missing region value|Missing required argument.*backend|backend .*(not|un)configured|Invalid backend configuration|-backend-config/i.test(t)) return { problem: "backend-config" };
  if (/Backend initialization required|Module not installed|Missing required provider|Required plugins are not installed|Plugin .* not installed|run:? +terraform init|run:? +tofu init/i.test(t)) return { problem: "not-initialized" };
  if (/state lock|Error acquiring the state lock/i.test(t)) return { problem: "locked" };
  return {};
}

// ---- the program ----

const slug = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(-80) || "root";

const DROP_ENV = ["TF_LOG", "TF_LOG_PATH", "TF_LOG_CORE", "TF_LOG_PROVIDER", "TF_CLI_ARGS", "TF_CLI_ARGS_plan", "TF_CLI_ARGS_apply", "TF_CLI_ARGS_init", "TFLINT_LOG", "BC_API_KEY", "PRISMA_API_URL", "TF_WORKSPACE", "TF_DATA_DIR", "TF_REATTACH_PROVIDERS"];

function exec(bin, args, { cwd, env, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let size = 0;
    let done = false;
    let timedOut = false;
    let child;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...r, ...(timedOut ? { timedOut: true } : {}) });
    };
    try {
      child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ code: 127, out: "", err: `${bin} could not start: ${e.message}` });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const take = (chunk, which) => {
      size += chunk.length;
      if (size > 96 << 20) return child.kill("SIGKILL");
      if (which === "o") out += chunk;
      else err += chunk;
    };
    child.stdout.setEncoding("utf8").on("data", (c) => take(c, "o"));
    child.stderr.setEncoding("utf8").on("data", (c) => take(c, "e"));
    child.on("error", (e) => finish({ code: e.code === "ENOENT" ? 127 : 1, out, err: e.code === "ENOENT" ? `${bin} is not installed or not on PATH` : e.message }));
    child.on("close", (code, signal) => finish({ code: code ?? (signal ? 137 : 1), out, err }));
  });
}

function which(name, pathEnv = process.env.PATH) {
  for (const d of String(pathEnv ?? "").split(path.delimiter)) {
    if (!d) continue;
    const p = path.join(d, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

export function stateRootFor(workdir) {
  return process.env.ASK_KIT_TERRAFORM_STATE || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "ask-kit", "terraform-kit", slug(workdir));
}

// The kit's module source: make(ctx) returns the `terraform` global.
export function make({ settings, push, cwd, act }) {
  const t = makeTerraform({ bin: settings?.TF_BIN || null, workdir: settings?.WORKDIR || cwd || process.cwd(), push, act: !!act });
  /** The pull request check (lib/gate.mjs): o overrides the repository's .ask-kit/terraform.json. */
  t.gate = (o = {}) => gate({ workdir: t.workdir, defaultBin: t.bin, ...o });
  return t;
}

export function makeTerraform({ bin: binSetting = null, workdir: wd, push = () => {}, act = false, executor = exec, lookup = which, stateRoot = null }) {
  const workdir = path.resolve(wd || process.cwd());
  const bin = binSetting || (lookup("terraform") ? "terraform" : lookup("tofu") ? "tofu" : "terraform");
  const state = stateRoot ?? stateRootFor(workdir);
  const dataDirFor = (dir, shadow = false) => {
    const d = path.join(state, shadow ? "data-copy" : "data", slug(path.relative(workdir, dir) || "."));
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const absDir = (p) => path.resolve(workdir, p ?? ".");
  const planFileFor = (dir) => {
    fs.mkdirSync(path.join(state, "plans"), { recursive: true });
    return path.join(state, "plans", slug(path.relative(workdir, dir) || ".") + ".tfplan");
  };
  const under = (p, root) => {
    const r = path.relative(root, path.resolve(workdir, p));
    return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
  };

  // A folder whose read-only init cannot work in place (no lock file to verify, or one that does not fit this platform)
  // is initialised in a copy of the repository in the state folder, so the lock file is never written into the repository.
  const shadowRoot = path.join(state, "shadow");
  const shadowed = new Set();
  const COPY_SKIP = new Set([".git", ".terraform", "node_modules", ".venv", "venv", "__pycache__"]);
  let shadowMade = false;
  const makeShadow = () => {
    if (shadowMade) return;
    fs.rmSync(shadowRoot, { recursive: true, force: true });
    fs.cpSync(workdir, shadowRoot, {
      recursive: true,
      filter: (src) => {
        if (under(src, state)) return false;
        const b = path.basename(src);
        if (COPY_SKIP.has(b)) return false;
        try {
          const st = fs.statSync(src);
          return st.isDirectory() || st.size <= 5 << 20;
        } catch {
          return false;
        }
      },
    });
    shadowMade = true;
  };

  const baseEnv = () => {
    const env = { ...process.env, NO_COLOR: "1", TF_IN_AUTOMATION: "1", TF_INPUT: "0", CHECKPOINT_DISABLE: "1", PAGER: "cat", EDITOR: "true", VISUAL: "true", GIT_EDITOR: "true", BROWSER: "true", GIT_TERMINAL_PROMPT: "0" };
    for (const k of DROP_ENV) delete env[k]; // debug logs print request headers
    return env;
  };

  /** The exact command a call would run, or a throw. Exported through `argv` so a test can see it without running anything. */
  const argv = (args, { internal = false, copy = false } = {}) => {
    const c = classifyTf(args);
    if (c.changing && !act && !internal) notInThisAsk(`${bin} ${args.slice(0, 5).join(" ").slice(0, 80)}`);
    const dir = absDir(c.chdir ?? ".");
    let rest = [...c.rest];
    if (TAKES_INPUT.has(c.sub) && !flag(rest, "-input")) rest.unshift("-input=false");
    if (c.sub === "plan") {
      const out = valueOf(rest, "-out");
      if (out != null && !under(out, state)) deny("plan -out writes a file; the kit saves plans in its own state folder, so leave -out off");
      if (out == null) rest.push(`-out=${planFileFor(dir)}`);
      if (!flag(rest, "-lock")) rest.push("-lock=false");
    }
    const env = baseEnv();
    // A change always runs in the real folder; a read of a folder that needed a copy runs in the copy.
    const useCopy = copy || (shadowed.has(dir) && !c.changing);
    env.TF_DATA_DIR = dataDirFor(dir, useCopy);
    const where = useCopy ? path.join(shadowRoot, path.relative(workdir, dir)) : dir;
    if (c.sub === "init") {
      fs.mkdirSync(path.join(state, "plugins"), { recursive: true });
      env.TF_PLUGIN_CACHE_DIR = path.join(state, "plugins");
    }
    return { bin, args: [`-chdir=${where}`, c.sub, ...rest], env, cwd: workdir, changing: c.changing, sub: c.sub, rest, dir };
  };

  // The command line for the journal, with -var and -backend-config values hidden.
  const shown = (a) => a.map((x, i) => (a[i - 1] === "-var" ? x.replace(/=.*$/s, "=***") : /^-(var|backend-config)=/.test(x) ? x.replace(/^(-[\w-]+=[^=]*)=.*$/s, "$1=***") : x)).join(" ");

  // Which backend a command needs initialised first (null: none). Commands that read a saved plan or the configuration only need providers.
  const needsInit = (c) => {
    if (["validate", "graph"].includes(c.sub) || (c.sub === "providers" && c.rest.includes("schema")) || (c.sub === "show" && c.rest.some((x) => !x.startsWith("-")))) return { backend: false };
    if (["plan", "apply", "destroy", "refresh", "import", "taint", "untaint", "force-unlock", "state", "output", "show", "workspace", "test"].includes(c.sub)) return { backend: true };
    return null;
  };

  /** Run `terraform <args>` (first argument may be -chdir=<dir>). Never throws on a non-zero exit. */
  const run = (...args) => runWith(args.map(String));

  const runWith = async (args, { internal = false, copy = false } = {}) => {
    let p = argv(args, { internal, copy });
    if (!internal) {
      const need = needsInit(classifyTf(args));
      if (need && ![...inited.entries()].some(([k, v]) => k.startsWith(p.dir + "|") && v.ok && !(p.changing && v.shadow))) {
        const i = await init(p.dir, { backend: need.backend, shadowOk: !p.changing });
        if (!i.ok) return { code: 1, out: "", err: mask(i.error ?? "init failed"), problem: i.problem ?? "other", ...(i.missingVariables ? { missingVariables: i.missingVariables } : {}), stage: "init" };
        p = argv(args, { internal, copy });
      }
    }
    const started = Date.now();
    const r = await executor(p.bin, p.args, { cwd: p.cwd, env: p.env, timeoutMs: ["plan", "apply", "destroy", "init", "refresh", "test"].includes(p.sub) ? 900_000 : 300_000 });
    let out = r.out;
    let extra = {};
    if (r.code === 0 || (p.sub === "plan" && r.code === 2)) {
      if (p.sub === "show" && flag(p.rest, "-json")) {
        try {
          out = JSON.stringify(maskShow(JSON.parse(out)));
        } catch {
          out = mask(out);
        }
      } else if (p.sub === "output" && (flag(p.rest, "-json") || flag(p.rest, "-raw"))) {
        // A named -json or -raw output prints the value even when it is sensitive: ask for all of them and mask.
        const name = p.rest.find((x) => !x.startsWith("-"));
        const all = await executor(p.bin, [`-chdir=${p.dir}`, "output", "-json"], { cwd: p.cwd, env: p.env, timeoutMs: 120_000 });
        let parsed = null;
        try {
          parsed = JSON.parse(all.out || "{}");
        } catch {}
        if (!parsed) out = "";
        else if (name && !parsed[name]) {
          r.code = 1;
          r.err = `The output variable ${name} is not defined`;
          out = "";
        } else if (flag(p.rest, "-raw")) {
          if (parsed[name]?.sensitive) deny(`output ${name} is sensitive; its value is not returned`);
          out = mask(typeof parsed[name]?.value === "string" ? parsed[name].value : JSON.stringify(parsed[name]?.value));
        } else {
          const masked = maskOutputs(parsed);
          out = JSON.stringify(name ? masked[name].value : masked);
        }
      } else if (flag(p.rest, "-json")) out = maskJsonText(out);
      else out = mask(out);
    } else out = mask(out);
    const err = mask(r.err).slice(0, 6000);
    if (p.changing && !internal) {
      // What a copy or a cached init saw is out of date now.
      inited.clear();
      shadowed.clear();
      shadowMade = false;
    }
    if (r.code !== 0 && !(p.sub === "plan" && r.code === 2) && !(p.sub === "fmt" && r.code === 3)) extra = diagnose(`${err}\n${out}`);
    const res = { code: r.code, out, err, ...extra, ...(r.timedOut ? { timedOut: true } : {}) };
    push({ kind: "terraform", detail: mask(`${p.bin} ${shown(p.args)}`).slice(0, 200), ms: Date.now() - started, code: res.code, size: res.out.length });
    return res;
  };

  /** As run, with the output parsed as JSON. Throws terraform's error on failure. */
  const json = async (...args) => {
    const r = await run(...args);
    if (r.code !== 0) throw new Error(`${bin} ${args.slice(0, 4).join(" ")}: ${(r.err || r.out).trim().slice(0, 500)}`);
    return r.out.trim() ? JSON.parse(r.out) : null;
  };

  // ---- tflint and checkov ----

  const toolEnv = () => {
    const env = baseEnv();
    env.BC_SKIP_MAPPING = "TRUE";
    env.CKV_IGNORE_HIDDEN_DIRECTORIES = "true";
    env.PYTHONIOENCODING = "utf-8";
    return env;
  };

  const resolveCheckov = (dir) => {
    if (lookup("checkov")) return { cmd: "checkov", pre: [], via: "checkov", env: {} };
    if (!lookup("uv") && !lookup("uvx")) return null;
    // A repository that pins checkov with uv: run it from the lock file, with the environment kept in the state folder.
    for (let d = dir; under(d, workdir); d = path.dirname(d)) {
      try {
        const py = fs.readFileSync(path.join(d, "pyproject.toml"), "utf8");
        if (/checkov/i.test(py) && fs.existsSync(path.join(d, "uv.lock")) && lookup("uv")) return { cmd: "uv", pre: ["run", "--frozen", "--project", d, "checkov"], via: "uv run checkov", env: { UV_PROJECT_ENVIRONMENT: path.join(state, "venv") } };
      } catch {}
      if (d === workdir) break;
    }
    return lookup("uvx") ? { cmd: "uvx", pre: ["checkov"], via: "uvx checkov", env: {} } : { cmd: "uv", pre: ["tool", "run", "checkov"], via: "uv tool run checkov", env: {} };
  };

  /** Run tflint or checkov with the same read/change sorting. cwd of checkov is the state folder, so stray result files land there. */
  const tool = async (name, ...args) => {
    const a = args.map(String);
    const c = classifyTool(name, a);
    if (c.changing && !act) notInThisAsk(`${name} ${a.slice(0, 4).join(" ").slice(0, 80)}`);
    let cmd = name;
    let pre = [];
    let envx = {};
    let via = name;
    if (name === "checkov") {
      const r = resolveCheckov(workdir);
      if (!r) return { code: 127, out: "", err: "checkov is not installed, and neither uv nor uvx is available to run it" };
      ({ cmd, pre, env: envx, via } = r);
    }
    const started = Date.now();
    fs.mkdirSync(path.join(state, "cwd"), { recursive: true });
    const r = await executor(cmd, [...pre, ...a], { cwd: name === "checkov" ? path.join(state, "cwd") : workdir, env: { ...toolEnv(), ...envx }, timeoutMs: 900_000 });
    const res = { code: r.code, out: maskJsonText(r.out), err: mask(r.err).slice(0, 6000), via, ...(r.timedOut ? { timedOut: true } : {}) };
    push({ kind: name, detail: `${via} ${a.join(" ")}`.slice(0, 200), ms: Date.now() - started, code: res.code, size: res.out.length });
    return res;
  };

  const rel = (p) => path.relative(workdir, p) || ".";
  const parseJson = (t) => {
    try {
      return JSON.parse(t);
    } catch {
      const i = t.indexOf("{");
      const j = t.indexOf("[");
      const k = Math.min(...[i, j].filter((x) => x >= 0));
      if (Number.isFinite(k)) {
        try {
          return JSON.parse(t.slice(k));
        } catch {}
      }
      return null;
    }
  };

  // ---- init, validate, fmt ----

  const inited = new Map();
  /**
   * A read-only init in the state folder: providers and modules install there, the lock file is only verified
   * (-lockfile=readonly), nothing lands in the repository. backend: false (default) skips the backend;
   * true initialises it too, with backendConfig ("key=value" or a file path) for a partial backend block.
   * A folder with no lock file, or one that does not fit this platform, is initialised in a copy of the
   * repository instead (shadowOk), and the result says so.
   */
  const init = async (dirArg, { backend = false, backendConfig = [], shadowOk = true } = {}) => {
    const dir = absDir(dirArg);
    const key = `${dir}|${backend}|${backendConfig.join(",")}|${shadowOk}`;
    if (inited.has(key)) return inited.get(key);
    const base = [`-chdir=${dir}`, "init", `-backend=${backend}`, ...(backend ? ["-reconfigure"] : []), ...backendConfig.map((x) => `-backend-config=${x}`)];
    const hasLock = fs.existsSync(path.join(dir, ".terraform.lock.hcl"));
    let r = hasLock ? await runWith([...base, "-lockfile=readonly"], { internal: true }) : { code: 1, out: "", err: "no lock file", problem: "lockfile" };
    let note;
    if (r.code !== 0 && r.problem === "lockfile") {
      if (!shadowOk) r = { code: 1, out: "", err: `${rel(dir)} has no usable .terraform.lock.hcl, and a change needs a real init: run \`init\` with act (it writes the lock file into the repository) first`, problem: "lockfile" };
      else {
        // Retry in a copy. With a lock file that does not fit this platform the copy drops it: versions then follow the constraints.
        makeShadow();
        shadowed.add(dir);
        if (hasLock) {
          fs.rmSync(path.join(shadowRoot, path.relative(workdir, dir), ".terraform.lock.hcl"), { force: true });
          note = "the lock file does not fit this platform, so providers were chosen from the version constraints in a copy of the repository; the repository was not touched";
        } else note = "the folder has no lock file, so providers were chosen from the version constraints in a copy of the repository; the repository was not touched";
        r = await runWith(base, { internal: true, copy: true });
      }
    }
    const res = { ok: r.code === 0, dir: rel(dir), backend, ...(note && r.code === 0 ? { note, shadow: true } : {}), ...(r.code === 0 ? {} : { problem: r.problem ?? "other", ...(r.missingVariables ? { missingVariables: r.missingVariables } : {}), error: (r.err || r.out).trim().slice(0, 800) }) };
    if (res.ok) inited.set(key, res);
    return res;
  };

  /** validate -json for one folder (an init without a backend first): {ok, valid, errors, warnings, diagnostics:[{severity, summary, detail, file, line}]}. */
  const validate = async (dirArg) => {
    const dir = absDir(dirArg);
    const i = await init(dir);
    if (!i.ok) return { ok: false, stage: "init", path: rel(dir), problem: i.problem, error: i.error };
    const r = await run(`-chdir=${dir}`, "validate", "-json");
    const j = parseJson(r.out);
    if (!j) return { ok: false, stage: "validate", path: rel(dir), error: (r.err || r.out).trim().slice(0, 800) };
    return {
      ok: true,
      path: rel(dir),
      valid: !!j.valid,
      errors: j.error_count ?? 0,
      warnings: j.warning_count ?? 0,
      diagnostics: (j.diagnostics ?? []).map((d) => ({ severity: d.severity, summary: d.summary, detail: String(d.detail ?? "").replace(/\s+/g, " ").slice(0, 300), file: d.range?.filename ? path.join(rel(dir), d.range.filename) : null, line: d.range?.start?.line ?? null })),
    };
  };

  /** fmt -check -recursive: the files that are not formatted. */
  const fmt = async (dirArg, { recursive = true } = {}) => {
    const dir = absDir(dirArg);
    const r = await run(`-chdir=${dir}`, "fmt", "-check", ...(recursive ? ["-recursive"] : []));
    const files = r.out.split("\n").map((x) => x.trim()).filter(Boolean).map((f) => path.join(rel(dir), f));
    if (r.code === 0 || r.code === 3) return { ok: true, formatted: r.code === 0, path: rel(dir), unformatted: files };
    return { ok: false, path: rel(dir), error: (r.err || r.out).trim().slice(0, 600) };
  };

  // ---- tflint ----

  const findUp = (names, from) => {
    for (let d = from; ; d = path.dirname(d)) {
      for (const n of names) if (fs.existsSync(path.join(d, n))) return path.join(d, n);
      if (d === workdir || !under(d, workdir) || d === path.dirname(d)) return null;
    }
  };

  /** tflint over a folder (--recursive for a tree). Runs `tflint --init` once when the config's plugins are missing. */
  const lint = async (dirArg, { recursive = false, config = null } = {}) => {
    const dir = absDir(dirArg);
    const conf = config ? absDir(config) : findUp([".tflint.hcl"], dir);
    const args = ["--chdir", dir, "--format", "json", ...(conf ? ["--config", conf] : []), ...(recursive ? ["--recursive"] : [])];
    let r = await tool("tflint", ...args);
    if (r.code === 127) return { ok: false, error: r.err };
    let j = parseJson(r.out);
    if ((!j || j.errors?.length) && /--init|plugin.*(not found|install)|Failed to initialize plugins/i.test(`${r.err}\n${r.out}`)) {
      await tool("tflint", "--init", "--chdir", dir, ...(conf ? ["--config", conf] : []));
      r = await tool("tflint", ...args);
      j = parseJson(r.out);
    }
    if (!j) return { ok: false, path: rel(dir), error: (r.err || r.out).trim().slice(0, 800) };
    // tflint writes file names relative to where it ran (the repository) or, in some versions, to --chdir: take the one that exists.
    const at = (fn) => (!fn ? null : path.isAbsolute(fn) ? rel(fn) : fs.existsSync(path.join(workdir, fn)) ? path.normalize(fn) : rel(path.join(dir, fn)));
    const issues = (j.issues ?? []).map((x) => ({ rule: x.rule?.name, severity: x.rule?.severity, message: x.message, file: at(x.range?.filename), line: x.range?.start?.line ?? null, link: x.rule?.link }));
    const errors = (j.errors ?? []).map((e) => ({ severity: e.severity, summary: e.summary ?? e.message, file: at(e.range?.filename), line: e.range?.start?.line ?? null }));
    return { ok: !issues.length && !errors.length, path: rel(dir), config: conf ? rel(conf) : null, issues, errors, byRule: countBy(issues, "rule"), bySeverity: countBy(issues, "severity") };
  };

  // ---- checkov ----

  /** The baseline file that applies to a folder: in the folder, above it, or in a folder directly below the repository root. */
  const findBaseline = (dir) => {
    const up = findUp([".checkov.baseline"], dir);
    if (up) return up;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(dir, e.name, ".checkov.baseline"))) return path.join(dir, e.name, ".checkov.baseline");
    } catch {}
    return null;
  };

  /** Checkov over a folder with the repository's baseline when it has one; failed checks with file:line. */
  const security = async (dirArg, { framework = "terraform", baseline: baselineArg = undefined } = {}) => {
    const asked = absDir(dirArg);
    const baseline = baselineArg === false ? null : baselineArg ? absDir(baselineArg) : findBaseline(asked);
    // Baseline paths are relative to the folder the baseline was made from, so scan that folder.
    const scanDir = baseline ? path.dirname(baseline) : asked;
    const args = ["--directory", scanDir, "--framework", framework, "--quiet", "--compact", "--skip-download", "-o", "json", ...(baseline ? ["--baseline", baseline] : [])];
    const r = await tool("checkov", ...args);
    if (r.code === 127) return { ok: false, error: r.err };
    const parsed = parseJson(r.out);
    const j = Array.isArray(parsed) ? parsed.find((x) => x.check_type === framework) ?? parsed[0] : parsed;
    if (!j?.results && !j?.summary) return { ok: false, path: rel(asked), via: r.via, error: (r.err || r.out).trim().slice(0, 800) };
    const failedAll = (j.results?.failed_checks ?? []).map((c) => ({ id: c.check_id, name: c.check_name, resource: c.resource, file: path.join(rel(scanDir), String(c.file_path ?? "").replace(/^\/+/, "")), line: c.file_line_range?.[0] ?? null, guideline: c.guideline ?? undefined }));
    const failed = failedAll.filter((c) => under(c.file, asked));
    return {
      ok: failed.length === 0,
      path: rel(asked),
      scanned: rel(scanDir),
      via: r.via,
      baseline: baseline ? rel(baseline) : null,
      summary: j.summary ?? null,
      failed,
      byCheck: countBy(failed, "id"),
      ...(r.code > 1 ? { error: r.err.trim().slice(0, 600) } : {}),
    };
  };

  // ---- plan, state, outputs ----

  const failure = (stage, r) => ({ ok: false, stage, problem: r.problem ?? "other", ...(r.missingVariables ? { missingVariables: r.missingVariables } : {}), error: (r.err || r.out).trim().slice(0, 800) });

  const summarizePlan = (j) => {
    const changes = (j.resource_changes ?? [])
      .filter((rc) => !rc.change?.actions?.every((x) => x === "no-op"))
      .map((rc) => {
        const c = rc.change;
        const before = c.before && typeof c.before === "object" ? c.before : {};
        const after = c.after && typeof c.after === "object" ? c.after : {};
        const unknown = c.after_unknown && typeof c.after_unknown === "object" ? c.after_unknown : {};
        const keys = new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(unknown)]);
        const changed = [...keys].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]) || unknown[k] === true).sort();
        const a = c.actions;
        const action = a.length === 2 ? "replace" : a[0];
        return { address: rc.address, type: rc.type, actions: a, action, ...(rc.action_reason ? { reason: rc.action_reason } : {}), ...(["update", "replace"].includes(action) ? { changedAttributes: changed.slice(0, 30) } : {}) };
      });
    const counts = {};
    for (const c of changes) counts[c.action] = (counts[c.action] ?? 0) + 1;
    return { counts, changes: changes.slice(0, 300), more: Math.max(0, changes.length - 300), outputs: Object.entries(j.output_changes ?? {}).filter(([, c]) => !c.actions?.every((x) => x === "no-op")).map(([name, c]) => ({ name, actions: c.actions })) };
  };

  /**
   * What a plan of a root would change: an init with the backend, a plan with -lock=false -input=false saved in the state folder,
   * then a masked summary. A missing credential, backend setting or variable is reported as such, not as a failure to guess at.
   * backend: false plans against an empty local state instead.
   */
  const plan = async (dirArg, { vars = {}, varFiles = [], destroy = false, refreshOnly = false, target = [], backend = true, backendConfig = [] } = {}) => {
    const dir = absDir(dirArg);
    const i = await init(dir, { backend, backendConfig });
    if (!i.ok) return { ok: false, stage: "init", path: rel(dir), problem: i.problem, ...(i.missingVariables ? { missingVariables: i.missingVariables } : {}), error: i.error };
    const args = [`-chdir=${dir}`, "plan", "-detailed-exitcode", ...(destroy ? ["-destroy"] : []), ...(refreshOnly ? ["-refresh-only"] : []), ...target.map((t) => `-target=${t}`), ...varFiles.map((f) => `-var-file=${absDir(f)}`), ...Object.entries(vars).map(([k, v]) => `-var=${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)];
    const r = await run(...args);
    if (r.code !== 0 && r.code !== 2) return { path: rel(dir), ...failure("plan", r) };
    const j = await json(`-chdir=${dir}`, "show", "-json", planFileFor(dir)).catch((e) => ({ error: String(e.message) }));
    if (j?.error) return { ok: false, stage: "show", path: rel(dir), error: j.error };
    return { ok: true, path: rel(dir), hasChanges: r.code === 2, backend, ...summarizePlan(j), terraformVersion: j.terraform_version };
  };

  const flat = (m, acc = []) => {
    for (const r of m?.resources ?? []) acc.push(r);
    for (const c of m?.child_modules ?? []) flat(c, acc);
    return acc;
  };

  /** What the state of a root holds: addresses, outputs, and, with `address`, that resource's values (sensitive ones masked). */
  const stateOf = async (dirArg, { address = null, backend = true, backendConfig = [] } = {}) => {
    const dir = absDir(dirArg);
    const i = await init(dir, { backend, backendConfig });
    if (!i.ok) return { ok: false, stage: "init", path: rel(dir), problem: i.problem, error: i.error };
    const r = await run(`-chdir=${dir}`, "show", "-json");
    if (r.code !== 0) return { path: rel(dir), ...failure("show", r) };
    const j = parseJson(r.out) ?? {};
    const all = flat(j.values?.root_module);
    const res = all.map((x) => ({ address: x.address, mode: x.mode, type: x.type, provider: x.provider_name }));
    const out = {
      ok: true,
      path: rel(dir),
      terraformVersion: j.terraform_version,
      empty: !all.length && !Object.keys(j.values?.outputs ?? {}).length,
      count: res.length,
      byType: countBy(res),
      resources: res.slice(0, 500),
      ...(res.length > 500 ? { truncated: res.length - 500 } : {}),
      outputs: Object.entries(j.values?.outputs ?? {}).map(([name, o]) => ({ name, sensitive: !!o.sensitive, value: o.value })),
    };
    if (address) {
      const hit = all.find((x) => x.address === address);
      if (hit) out.resource = { address: hit.address, mode: hit.mode, type: hit.type, provider: hit.provider_name, values: hit.values };
      else out.matches = res.filter((x) => x.address.startsWith(address) || x.address.includes(address)).map((x) => x.address).slice(0, 50);
    }
    return out;
  };

  /** Outputs of a root as the state has them; sensitive ones masked. */
  const outputs = async (dirArg, o = {}) => {
    const s = await stateOf(dirArg, o);
    return s.ok ? { ok: true, path: s.path, outputs: s.outputs } : s;
  };

  // ---- static reading: no init, no binary ----

  let all = null;
  const scanned = () => (all ??= scanRepo(workdir));
  /** Every folder with Terraform files under `from` (default: the whole repository), as plain objects. Cached. */
  const repo = ({ from = null } = {}) => {
    const root = from ? absDir(from) : workdir;
    return [...scanned().values()].filter((f) => under(f.dir, root));
  };
  /** The scanned folder for a path (relative to the repository), or a throw naming the folders there are. */
  const folder = (p) => {
    const d = absDir(p);
    const f = scanned().get(d);
    if (!f) throw new Error(`no Terraform files in ${rel(d)}; folders with .tf files: ${[...scanned().values()].slice(0, 40).map((x) => x.path).join(", ")}`);
    return f;
  };

  /** The nearest file called `name` in the folder, above it (up to the repository), or in a folder directly below it: its path relative to the repository, or null. */
  const locate = (name, from = ".") => {
    const dir = absDir(from);
    const up = findUp([name], dir);
    if (up) return rel(up);
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(dir, e.name, name))) return rel(path.join(dir, e.name, name));
    } catch {}
    return null;
  };

  const detected = () => ({ tf: lookup(bin) ?? null, tflint: lookup("tflint") ?? null, checkov: lookup("checkov") ?? null, uv: lookup("uvx") ?? lookup("uv") ?? null });

  return {
    /** The program this kit runs: terraform, or tofu. */
    bin,
    /** The repository every call is about, as an absolute path. */
    workdir,
    /** The kit's folder for init data, plans and caches (outside the repository). */
    stateDir: state,
    /** True when this ask may change things. */
    act,

    run,
    json,
    tool,
    argv,
    init,
    validate,
    fmt,
    lint,
    security,
    plan,
    state: stateOf,
    outputs,

    repo,
    folder,
    locate,
    references,
    tfvars: (p) => readTfvars(absDir(p)),
    lock: (p) => readLock(absDir(p)),
    satisfies,
    closure: (p) => closure(scanned(), absDir(p)),
    countBy,

    /** Version of the program and which companions are installed. */
    async version() {
      const r = await run("version", "-json");
      let v = null;
      try {
        v = JSON.parse(r.out);
      } catch {}
      return { bin, version: v?.terraform_version ?? null, platform: v?.platform ?? null, installed: !!detected().tf, tflint: !!detected().tflint, checkov: !!detected().checkov, uv: !!detected().uv, ...(r.code !== 0 && !v ? { error: (r.err || r.out).trim().slice(0, 200) } : {}) };
    },
    summarizePlan,
  };
}

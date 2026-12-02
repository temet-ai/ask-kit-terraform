// Offline: the pull request check over a made-up repository, with a stand-in for every program it runs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gate, unitOf, testFailures, offlineEnv, readConfig } from "../lib/gate.mjs";

test("a changed file belongs to its root or module; a tests folder to its parent", () => {
  assert.equal(unitOf("infra/roots/watch-house/main.tf"), "infra/roots/watch-house");
  assert.equal(unitOf("infra/modules/lamp/tests/fixtures/x/main.tf"), "infra/modules/lamp");
  assert.equal(unitOf("modules/lamp/variables.tf"), "modules/lamp");
  assert.equal(unitOf("stacks/bells/tests/ring.tftest.hcl"), "stacks/bells");
});

test("a test run's failures: failing runs with their place, errors, the summary, and lines that are not JSON", () => {
  const lines = [
    { type: "test_run", test_run: { status: "pass" }, "@message": "  run \"lit\"... pass" },
    { type: "test_run", test_run: { status: "fail" }, "@message": "  run \"dark\"... fail" },
    { "@level": "error", "@message": "Test assertion failed", "@testrun": "dark", diagnostic: { detail: "the lamp is out", range: { filename: "tests/lamp.tftest.hcl", start: { line: 7 } } } },
    { type: "test_summary", "@message": "Failure! 1 passed, 1 failed." },
  ].map((x) => JSON.stringify(x));
  const out = testFailures([...lines, "panic: the gnome escaped"].join("\n"));
  assert.ok(!out.includes('"lit"'));
  assert.match(out, /run "dark"\.\.\. fail/);
  assert.match(out, /Test assertion failed\n {2}the lamp is out\n {2}on tests\/lamp\.tftest\.hcl line 7, in run "dark"/);
  assert.match(out, /Failure! 1 passed, 1 failed\./);
  assert.match(out, /panic: the gnome escaped/);
});

test("init, validate and test get no cloud credentials", () => {
  const e = offlineEnv({ AWS_PROFILE: "watch", AWS_SECRET_ACCESS_KEY: "x", DATABRICKS_TOKEN: "y", PATH: "/bin" });
  assert.equal(e.AWS_PROFILE, undefined);
  assert.equal(e.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(e.DATABRICKS_TOKEN, undefined);
  assert.equal(e.AWS_SHARED_CREDENTIALS_FILE, "/dev/null");
  assert.equal(e.PATH, "/bin");
});

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tf-gate-"));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const write = (f, t) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), t));
  write("infra/modules/lamp/main.tf", 'variable "n" {}\n');
  write("infra/roots/watch-house/main.tf", 'module "lamp" {\n  source = "../../modules/lamp"\n  n = 1\n}\n');
  write("infra/roots/watch-house/.terraform.lock.hcl", "# lock\n");
  write("infra/roots/guild/main.tf", "# no lamps here\n");
  write(".ask-kit/terraform.json", JSON.stringify({ bin: "tofu", eachUnit: [{ label: "tags", run: ["sh", "checks/tags.sh", "{unit}", "{test_json}"] }], once: [{ label: "self-test", run: ["sh", "checks/self.sh"] }], advice: "Fix these." }));
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "start");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "brighter");
  return { root, git, write };
}

test("a changed module brings in its callers; each unit gets every step, and a failure is listed with its output", async () => {
  const { root, git, write } = repo();
  write("infra/modules/lamp/main.tf", 'variable "n" {\n  type = number\n}\n');
  git("commit", "-qam", "brighter lamp");
  const calls = [];
  const run = async (cmd, args, { cwd, env }) => {
    calls.push({ cmd, args, cwd, offline: env.AWS_SHARED_CREDENTIALS_FILE === "/dev/null" });
    if (cmd === "checkov" && args.includes("infra/roots/watch-house")) return { code: 1, out: "Check: CKV_LAMP_1: lamp is not lit\n\tFAILED" };
    if (args[1] === "test") return { code: 0, out: '{"type":"test_summary","@message":"Success!"}' };
    return { code: 0, out: "" };
  };
  const r = await gate({ workdir: root, run });
  assert.deepEqual(r.units, ["infra/modules/lamp", "infra/roots/watch-house"]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failed, ["infra/roots/watch-house: checkov"]);
  assert.match(r.text, /^Checking infra\/modules\/lamp\nChecking infra\/roots\/watch-house\n\n== infra\/roots\/watch-house: checkov: failed\nCheck: CKV_LAMP_1/m);
  assert.match(r.text, /Failed:\n- infra\/roots\/watch-house: checkov\nFix these\.$/);
  const steps = calls.filter((c) => c.args.includes("infra/roots/watch-house") || c.args.includes("-chdir=infra/roots/watch-house") || c.args.includes("--chdir=infra/roots/watch-house")).map((c) => `${c.cmd} ${c.args.find((a) => /^(fmt|init|validate|test|config)$/.test(a)) ?? c.args[0]}`);
  assert.deepEqual(steps, ["tofu fmt", "tofu init", "tofu validate", "tofu test", "sh checks/tags.sh", "tflint --chdir=infra/roots/watch-house", "checkov -d", "trivy config"]);
  assert.ok(calls.filter((c) => /^-chdir=/.test(c.args[0])).every((c) => c.offline), "init, validate and test run offline");
  assert.ok(calls.every((c) => c.cwd !== root), "everything runs in a copy of the committed tree");
  assert.ok(calls.some((c) => c.args.join(" ") === "checks/self.sh"), "the once-only checks run");
});

test("a lock file that init changed fails; nothing changed fails; no Terraform changed passes", async () => {
  const { root, git, write } = repo();
  const nothing = await gate({ workdir: root, run: async () => ({ code: 0, out: "" }) });
  assert.equal(nothing.ok, false);
  assert.equal(nothing.text, "The pull request changes nothing.");

  write("README.md", "# The Watch\n");
  git("add", ".");
  git("commit", "-qm", "readme");
  const docs = await gate({ workdir: root, run: async () => ({ code: 0, out: "" }) });
  assert.deepEqual([docs.ok, docs.text], [true, "No Terraform changed; this check has nothing to run."]);

  write("infra/roots/watch-house/main.tf", "# brighter\n");
  git("commit", "-qam", "root");
  const run = async (cmd, args, { cwd }) => {
    if (args[1] === "init") fs.writeFileSync(path.join(cwd, "infra/roots/watch-house/.terraform.lock.hcl"), "# lock, newer\n");
    return { code: 0, out: "" };
  };
  const lock = await gate({ workdir: root, run });
  assert.deepEqual(lock.failed, ["infra/roots/watch-house: .terraform.lock.hcl out of date"]);
  assert.match(lock.text, /Run tofu init in infra\/roots\/watch-house and commit its \.terraform\.lock\.hcl\./);
});

test("bin/gate.mjs runs the check with no ask-kit: the report, and exit 1 on a failure", () => {
  const { root, git, write } = repo();
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "gate.mjs");
  const go = (...a) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...a], { cwd: root, encoding: "utf8" }) };
    } catch (e) {
      return { code: e.status, out: e.stdout + e.stderr };
    }
  };
  assert.deepEqual(go(), { code: 1, out: "The pull request changes nothing.\n" });
  write("README.md", "# The Watch\n");
  git("add", ".");
  git("commit", "-qm", "readme");
  assert.deepEqual(go("base=origin/main"), { code: 0, out: "No Terraform changed; this check has nothing to run.\n" });
  assert.equal(go("colour=red").code, 2);
});

test("a branch cut before the settings file reads it from its base", () => {
  const { root, git } = repo();
  git("rm", "-q", ".ask-kit/terraform.json");
  git("commit", "-qm", "older");
  const c = readConfig(root, "origin/main");
  assert.equal(c.file, ".ask-kit/terraform.json on origin/main");
  assert.equal(c.values.bin, "tofu");
});

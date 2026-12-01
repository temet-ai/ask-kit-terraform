// Offline: the scripts over a made-up repository (fixtures/repo) and a fake terraform, tflint and checkov.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fake, run, FIXTURE } from "./helpers.mjs";

const VERSION = JSON.stringify({ terraform_version: "1.17.2", platform: "linux_amd64" });
const basic = (bin, args) => (args.includes("version") ? { code: 0, out: VERSION, err: "" } : { code: 0, out: "", err: "" });

test("layout: roots, modules, tests, what each creates and who calls it", async () => {
  const { tf } = fake({ script: basic });
  const r = await run("layout", { terraform: tf }, {});
  assert.deepEqual(r.counts, { roots: 2, modules: 2, tests: 1, examples: 0 });
  const app = r.roots.find((x) => x.path === "infra/roots/acme-app");
  assert.equal(app.backend.type, "s3");
  assert.equal(app.backend.partial, true);
  assert.deepEqual(app.resourceTypes, { random_id: 1 });
  assert.deepEqual(app.moduleCalls.map((m) => m.name), ["naming", "logs", "data", "vpc"]);
  assert.equal(app.moduleCalls.find((m) => m.name === "logs").target, "infra/modules/bucket");
  assert.equal(app.moduleCalls.find((m) => m.name === "vpc").target, undefined);
  assert.equal(app.reaches.resources, 4); // random_id + the bucket module's three
  assert.equal(app.reaches.byType.aws_s3_bucket, 1);
  assert.equal(app.reaches.dataSources, 1);
  assert.deepEqual(app.variables.required, ["env"]);
  const bucket = r.modules.find((x) => x.path === "infra/modules/bucket");
  assert.deepEqual(bucket.usedBy.map((u) => u.name).sort(), ["data", "logs"]);
  assert.equal(bucket.resources, 3);
  assert.equal(bucket.dataSources, 1);
  assert.equal(r.other[0].path, "infra/tests/smoke");
  assert.equal(r.other[0].kind, "test");
  const d = await run("layout", { terraform: tf }, { detail: true, from: "infra/modules/bucket" });
  const b = d.modules.find((x) => x.path === "infra/modules/bucket");
  assert.deepEqual(b.resourceList.find((x) => x.address === "aws_s3_bucket_versioning.this"), { address: "aws_s3_bucket_versioning.this", file: "infra/modules/bucket/main.tf", line: 8, multiple: "count" });
  assert.equal(d.roots.length, 0);
});

test("inputs: variables with no default, what supplies them, masked defaults, outputs", async () => {
  const { tf } = fake({ script: basic });
  const app = await run("inputs", { terraform: tf }, { path: "infra/roots/acme-app" });
  assert.deepEqual(app.required, ["env"]);
  assert.deepEqual(app.variables.find((v) => v.name === "env").suppliedBy, ["terraform.auto.tfvars.json"]);
  assert.equal(app.variables.find((v) => v.name === "region").default, '"eu-west-2"');
  assert.deepEqual(app.tfvars, [{ file: "terraform.auto.tfvars.json", loadedAutomatically: true, sets: ["env"] }]);
  assert.deepEqual(app.outputs.map((o) => o.name), ["logs_arn", "suffix"]);
  assert.ok(!JSON.stringify(app).includes("dev"), "tfvars values are not read out");
  const m = await run("inputs", { terraform: tf }, { path: "infra/modules/bucket" });
  assert.deepEqual(m.required, ["name"]);
  const tok = m.variables.find((v) => v.name === "api_token");
  assert.equal(tok.default, "***");
  assert.ok(tok.sensitive);
  assert.match(tok.description, /^Token for the audit sink\. } not a block end$/);
  assert.equal(m.outputs.find((o) => o.name === "audit_secret").sensitive, true);
  assert.equal(m.variables.find((v) => v.name === "tags").default, '{ team = "acme" }');
  assert.ok(!JSON.stringify(m).includes("tok-abc123"));
  await assert.rejects(() => run("inputs", { terraform: tf }, { path: "infra/nothing" }), /no Terraform files in infra\/nothing; folders with \.tf files: .*infra\/roots\/acme-app/);
});

test("find: a resource, a module call, a module folder and who calls it, a variable", async () => {
  const { tf } = fake({ script: basic });
  const r = await run("find", { terraform: tf }, { query: "aws_s3_bucket.this" });
  assert.equal(r.definitions.length, 1);
  assert.deepEqual([r.definitions[0].file, r.definitions[0].line], ["infra/modules/bucket/main.tf", 3]);
  assert.ok(r.references.some((x) => x.file === "infra/modules/bucket/main.tf" && x.line === 10 && x.attribute === "bucket"));
  const t = await run("find", { terraform: tf }, { query: "aws_s3_bucket" });
  assert.equal(t.counts.definitions, 1);
  const f = await run("find", { terraform: tf }, { query: "bucket" });
  assert.deepEqual(f.moduleFolders.map((m) => m.path), ["infra/modules/bucket"]);
  assert.deepEqual(f.calls.map((c) => c.name).sort(), ["data", "logs"]);
  const f2 = await run("find", { terraform: tf }, { query: "modules/naming" });
  assert.deepEqual(f2.calls.map((c) => c.in).sort(), ["infra/roots/acme-app", "infra/tests/smoke"]);
  const m = await run("find", { terraform: tf }, { query: "module.logs" });
  assert.equal(m.definitions[0].kind, "module call");
  assert.ok(m.references.some((x) => x.in === "output.logs_arn"));
  const v = await run("find", { terraform: tf }, { query: "var.env" });
  assert.equal(v.definitions[0].required, true);
  assert.ok(v.references.length >= 1);
  const d = await run("find", { terraform: tf }, { query: "data.aws_caller_identity.current" });
  assert.equal(d.definitions[0].kind, "data");
  assert.ok(d.references.length === 1);
  const none = await run("find", { terraform: tf }, { query: "aws_nothing.x" });
  assert.equal(none.counts.definitions, 0);
  assert.match(none.note, /nothing named/);
});

test("providers: required constraints, what the lock pins, and a lock that does not fit", async () => {
  const { tf } = fake({ script: basic });
  const r = await run("providers", { terraform: tf }, { path: "infra/roots/acme-app" });
  assert.equal(r.terraform.installed, "1.17.2");
  const root = r.roots[0];
  assert.equal(root.lockFile, true);
  assert.deepEqual(root.requiredVersion, [{ constraint: ">= 1.9", from: ["infra/roots/acme-app"] }, { constraint: ">= 1.5", from: ["infra/modules/naming", "infra/modules/bucket"] }]);
  const aws = root.providers.find((p) => p.name === "aws");
  assert.equal(aws.source, "hashicorp/aws");
  assert.equal(aws.locked, "5.39.0");
  assert.equal(aws.lockSatisfies, false);
  assert.deepEqual(aws.constraints.map((c) => c.version), ["~> 5.40", ">= 5.0"]);
  const rnd = root.providers.find((p) => p.name === "random");
  assert.equal(rnd.source, "hashicorp/random");
  assert.equal(rnd.lockSatisfies, true);
  assert.equal(rnd.hashes, 1);
  assert.ok(root.problems.some((p) => /hashicorp\/aws is locked at 5\.39\.0, which does not satisfy ~> 5\.40/.test(p)));
  assert.deepEqual(root.providerConfigs, ["aws"]);
  const all = await run("providers", { terraform: tf }, {});
  assert.equal(all.roots.length, 2);
  assert.ok(all.roots.find((x) => x.path.endsWith("acme-net")).problems.includes("no .terraform.lock.hcl in this folder"));
});

const TFLINT = JSON.stringify({ issues: [{ rule: { name: "terraform_unused_declarations", severity: "warning", link: "https://example.com/r" }, message: 'variable "x" is declared but not used', range: { filename: "roots/acme-app/main.tf", start: { line: 12 } } }], errors: [] });
const CHECKOV = JSON.stringify({ check_type: "terraform", results: { failed_checks: [{ check_id: "CKV_AWS_18", check_name: "Ensure the S3 bucket has access logging enabled", resource: "aws_s3_bucket.this", file_path: "/modules/bucket/main.tf", file_line_range: [3, 6], guideline: "https://example.com/g" }] }, summary: { passed: 4, failed: 1, skipped: 0, parsing_errors: 0, resource_count: 3 } });

test("checks: fmt, validate, tflint and checkov, each failure with file:line", async () => {
  const { tf, calls } = fake({
    script: (bin, args) => {
      if (bin === "tflint") return { code: 2, out: TFLINT, err: "" };
      if (bin === "checkov") return { code: 1, out: CHECKOV, err: "" };
      if (args.includes("version")) return { code: 0, out: VERSION, err: "" };
      if (args.includes("fmt")) return { code: 3, out: "modules/bucket/main.tf\n", err: "" };
      if (args.includes("init")) return { code: 0, out: "", err: "" };
      if (args.includes("validate")) return { code: 1, out: JSON.stringify({ valid: false, error_count: 1, warning_count: 0, diagnostics: [{ severity: "error", summary: "Reference to undeclared input variable", detail: "An input variable with the name \"zzz\" has not been declared.", range: { filename: "main.tf", start: { line: 30 } } }] }), err: "" };
      return { code: 0, out: "", err: "" };
    },
  });
  const r = await run("checks", { terraform: tf }, { path: "infra" });
  assert.deepEqual(r.fmt.unformatted, ["infra/modules/bucket/main.tf"]);
  assert.equal(r.fmt.formatted, false);
  assert.deepEqual(r.summary.validate, { passed: 0, failed: 2, errored: 0 });
  assert.deepEqual([r.validate[0].diagnostics[0].file, r.validate[0].diagnostics[0].line], ["infra/roots/acme-app/main.tf", 30]);
  assert.equal(r.tflint.issues[0].rule, "terraform_unused_declarations");
  assert.deepEqual([r.tflint.issues[0].file, r.tflint.issues[0].line], ["infra/roots/acme-app/main.tf", 12]);
  assert.deepEqual(r.tflint.byRule, { terraform_unused_declarations: 1 });
  assert.equal(r.checkov.ok, false);
  assert.deepEqual(r.checkov.failed.map((c) => [c.id, c.file, c.line]), [["CKV_AWS_18", "infra/modules/bucket/main.tf", 3]]);
  assert.deepEqual(r.summary.checkov, { failed: 1 });
  // the commands: validate and fmt in the real folders with data in the state folder, checkov from the state folder
  const v = calls.filter((c) => c.args.includes("validate"));
  assert.equal(v.length, 2);
  assert.ok(v.every((c) => c.env.TF_DATA_DIR.startsWith(tf.stateDir)));
  assert.ok(calls.some((c) => c.bin === "tflint" && c.args.includes("--recursive")));
});

test("checks: a tool that is not installed is skipped and said so; `only` limits the run", async () => {
  const { tf, calls } = fake({ have: [], script: () => ({ code: 127, out: "", err: "terraform is not installed" }) });
  const r = await run("checks", { terraform: tf }, { only: ["fmt", "tflint"] });
  assert.match(r.fmt.skipped, /not installed/);
  assert.match(r.tflint.skipped, /tflint is not installed/);
  assert.equal(r.checkov, undefined);
  assert.ok(!calls.some((c) => c.args.includes("validate")));
});

test("checks: checkov applies the repository's baseline from the folder it sits in, and filters to the path", async () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fake().state), "tfkit-repo-"));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "infra", ".checkov.baseline"), "{}");
  const { tf, calls } = fake({ workdir: dir, script: (bin) => (bin === "checkov" ? { code: 0, out: CHECKOV, err: "" } : basic(bin, [])) });
  const r = await tf.security("infra/roots/acme-app");
  assert.equal(r.baseline, "infra/.checkov.baseline");
  assert.equal(r.scanned, "infra");
  const c = calls.find((x) => x.bin === "checkov");
  assert.ok(c.args.includes("--baseline") && c.args.includes(path.join(dir, "infra", ".checkov.baseline")));
  assert.equal(r.failed.length, 0, "a failure in modules/bucket is outside the asked path");
  const all = await tf.security("infra");
  assert.equal(all.failed.length, 1);
});

const PLAN = {
  terraform_version: "1.17.2",
  resource_changes: [
    { address: "aws_s3_bucket.this", type: "aws_s3_bucket", change: { actions: ["update"], before: { tags: { a: "1" }, bucket: "b" }, after: { tags: { a: "2" }, bucket: "b" }, before_sensitive: {}, after_sensitive: {}, after_unknown: {} } },
    { address: "random_id.suffix", type: "random_id", change: { actions: ["create"], before: null, after: { byte_length: 4 }, after_unknown: { hex: true }, after_sensitive: {} } },
    { address: "aws_x.same", type: "aws_x", change: { actions: ["no-op"], before: {}, after: {} } },
    { address: "aws_y.r", type: "aws_y", action_reason: "replace_because_tainted", change: { actions: ["delete", "create"], before: { v: 1 }, after: { v: 2 }, after_unknown: {} } },
  ],
  output_changes: { o: { actions: ["create"], sensitive: false } },
};

test("runtime plan: a masked summary from the plan file, the plan saved in the state folder, nothing locked", async () => {
  const { tf, calls } = fake({
    script: (bin, args) => {
      if (args.includes("init")) return { code: 0, out: "", err: "" };
      if (args.includes("plan")) return { code: 2, out: "Plan: 1 to add", err: "" };
      if (args.includes("show")) return { code: 0, out: JSON.stringify(PLAN), err: "" };
      return basic(bin, args);
    },
  });
  const r = await run("runtime", { terraform: tf }, { path: "infra/roots/acme-app", what: "plan", vars: { env: "prod" }, backendConfig: ["bucket=example-bucket", "key=acme.tfstate"] });
  assert.equal(r.ok, true);
  assert.equal(r.hasChanges, true);
  assert.deepEqual(r.counts, { update: 1, create: 1, replace: 1 });
  assert.deepEqual(r.changes.find((c) => c.address === "aws_s3_bucket.this").changedAttributes, ["tags"]);
  assert.equal(r.changes.find((c) => c.address === "aws_y.r").reason, "replace_because_tainted");
  assert.equal(r.changes.find((c) => c.address === "random_id.suffix").changedAttributes, undefined);
  assert.ok(!r.changes.some((c) => c.address === "aws_x.same"));
  const init = calls.find((c) => c.args.includes("init"));
  assert.ok(init.args.includes("-backend-config=bucket=example-bucket") && init.args.includes("-backend=true") && init.args.includes("-lockfile=readonly"));
  const p = calls.find((c) => c.args.includes("plan"));
  assert.ok(p.args.includes("-lock=false") && p.args.includes("-input=false") && p.args.includes("-var=env=prod"));
  assert.ok(p.args.find((a) => a.startsWith("-out=")).slice(5).startsWith(tf.stateDir));
});

test("runtime: a missing credential, backend setting or variable is reported as such", async () => {
  const mk = (err, at = "init") => fake({ script: (bin, args) => (args.includes(at) ? { code: 1, out: "", err } : basic(bin, args)) });
  let f = mk("Error: No valid credential sources found");
  let r = await run("runtime", { terraform: f.tf }, { path: "infra/roots/acme-app", what: "plan" });
  assert.deepEqual([r.ok, r.stage, r.problem], [false, "init", "credentials"]);
  assert.match(r.say, /needs credentials/);
  f = mk('The attribute "bucket" is required by the backend.');
  r = await run("runtime", { terraform: f.tf }, { path: "infra/roots/acme-app", what: "state" });
  assert.equal(r.problem, "backend-config");
  f = fake({ script: (bin, args) => (args.includes("plan") ? { code: 1, out: "", err: 'The root module input variable "env" is not set, and has no default value.' } : basic(bin, args)) });
  r = await run("runtime", { terraform: f.tf }, { path: "infra/roots/acme-app", what: "plan" });
  assert.deepEqual([r.stage, r.problem, r.missingVariables], ["plan", "variables", ["env"]]);
  f = mk("Error: No valid credential sources found");
  r = await run("runtime", { terraform: f.tf }, { path: "infra/modules/bucket", what: "outputs" });
  assert.deepEqual(r.declaredOutputs.map((o) => o.name), ["arn", "audit_secret"]);
});

test("runtime state: addresses by type, one resource's values with sensitive ones masked, near matches", async () => {
  const state = {
    terraform_version: "1.17.2",
    values: {
      outputs: { pw: { sensitive: true, value: "hunter2" }, name: { sensitive: false, value: "acme" } },
      root_module: {
        resources: [{ address: "random_password.db", mode: "managed", type: "random_password", provider_name: "registry.terraform.io/hashicorp/random", values: { result: "hunter2", length: 16 }, sensitive_values: { result: true } }],
        child_modules: [{ address: "module.logs", resources: [{ address: "module.logs.aws_s3_bucket.this", mode: "managed", type: "aws_s3_bucket", provider_name: "registry.terraform.io/hashicorp/aws", values: { bucket: "acme-logs" }, sensitive_values: {} }] }],
      },
    },
  };
  const { tf } = fake({ script: (bin, args) => (args.includes("show") ? { code: 0, out: JSON.stringify(state), err: "" } : basic(bin, args)) });
  const s = await run("runtime", { terraform: tf }, { path: "infra/roots/acme-app", what: "state", address: "random_password.db" });
  assert.equal(s.count, 2);
  assert.deepEqual(s.byType, { random_password: 1, aws_s3_bucket: 1 });
  assert.equal(s.resource.values.result, "***");
  assert.equal(s.resource.values.length, 16);
  assert.ok(!JSON.stringify(s).includes("hunter2"));
  assert.deepEqual(s.outputs.map((o) => [o.name, o.value]), [["pw", "***"], ["name", "acme"]]);
  const near = await run("runtime", { terraform: tf }, { path: "infra/roots/acme-app", what: "state", address: "module.logs" });
  assert.deepEqual(near.matches, ["module.logs.aws_s3_bucket.this"]);
  const o = await run("runtime", { terraform: tf }, { path: "infra/roots/acme-app", what: "outputs" });
  assert.equal(o.outputs.find((x) => x.name === "pw").value, "***");
});

test("a folder with no lock file is initialised in a copy, the real folder is not touched, and a change refuses to run there", async () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fake().state), "tfkit-repo-"));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  const before = fs.readdirSync(path.join(dir, "infra/roots/acme-net")).sort();
  const { tf, calls } = fake({
    workdir: dir,
    act: true,
    script: (bin, args) => {
      if (args.includes("validate")) return { code: 0, out: JSON.stringify({ valid: true, error_count: 0, warning_count: 0, diagnostics: [] }), err: "" };
      return { code: 0, out: "", err: "" };
    },
  });
  const v = await tf.validate("infra/roots/acme-net");
  assert.equal(v.valid, true);
  const init = calls.find((c) => c.args.includes("init"));
  assert.match(init.args[0], new RegExp(`^-chdir=${tf.stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/shadow/infra/roots/acme-net$`));
  assert.ok(!init.args.includes("-lockfile=readonly"));
  assert.deepEqual(fs.readdirSync(path.join(dir, "infra/roots/acme-net")).sort(), before);
  assert.match((await tf.init("infra/roots/acme-net")).note ?? "", /no lock file/);
  const r = await tf.run("-chdir=infra/roots/acme-net", "apply", "-auto-approve");
  assert.equal(r.problem, "lockfile");
  assert.match(r.err, /run `init` with act/);
  assert.ok(!calls.some((c) => c.args.includes("apply")));
});

test("a repository with no Terraform files answers with a clear error and no files are written into it", async () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fake().state), "tfkit-empty-"));
  const { tf } = fake({ workdir: dir, script: basic });
  const r = await run("layout", { terraform: tf }, {});
  assert.deepEqual(r.counts, { roots: 0, modules: 0, tests: 0, examples: 0 });
  assert.deepEqual(fs.readdirSync(dir), []);
});

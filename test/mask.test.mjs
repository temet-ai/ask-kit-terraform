import test from "node:test";
import assert from "node:assert/strict";
import { mask, redact, maskBy, maskShow, maskOutputs, maskJsonText, diagnose } from "../terraform.mjs";
import { fake } from "./helpers.mjs";

test("token shapes, auth headers, URL passwords and key=value secrets are masked", () => {
  const t = mask(
    [
      "key AKIAIOSFODNN7EXAMPLE and ASIAIOSFODNN7EXAMPLE",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "token " + "dapi" + "0123456789abcdef0123456789abcdef",
      "Authorization: Bearer abc.def.ghi",
      "https://user:hunter2@example.com/repo.git",
      "DB_PASSWORD=hunter2 and api_key = \"abc123\"",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    ].join("\n"),
  );
  for (const bad of ["AKIAIOSFODNN7EXAMPLE", "ASIAIOSFODNN7EXAMPLE", "ghp_abcdef", "dapi0123", "Bearer abc", "hunter2", "abc123", "MIIB", "eyJhbGci"]) assert.ok(!t.includes(bad), `${bad} leaked: ${t}`);
});

test("terraform's own (sensitive value) text survives, ANSI codes and box lines are removed", () => {
  const t = mask("\u001b[31m╷\u001b[0m\n│ Error: x\n╵\ndb_password = (sensitive value)\n");
  assert.ok(!t.includes("\u001b"));
  assert.ok(!/[╷╵│]/.test(t));
  assert.match(t, /db_password = \(sensitive value\)/);
});

test("secret values in the environment are masked wherever they appear", () => {
  process.env.TF_TOKEN_example_com = "tfe-token-0123456789abcdef";
  try {
    assert.equal(mask("sent tfe-token-0123456789abcdef"), "sent ***");
  } finally {
    delete process.env.TF_TOKEN_example_com;
  }
});

test("JSON is masked without breaking it, and keys named like secrets are masked", () => {
  const out = maskJsonText(JSON.stringify({ access_key: { type: "string" }, db: { password: "hunter2", host: "h" }, list: [{ client_secret: "s" }], note: "x AKIAIOSFODNN7EXAMPLE" }));
  const j = JSON.parse(out);
  assert.deepEqual(j.access_key, { type: "string" });
  assert.equal(j.db.password, "***");
  assert.equal(j.db.host, "h");
  assert.equal(j.list[0].client_secret, "***");
  assert.ok(!out.includes("AKIAIOSFODNN7EXAMPLE"));
});

test("maskBy follows the sensitive tree", () => {
  assert.deepEqual(maskBy({ a: 1, b: { c: "s", d: "ok" }, l: ["x", "y"] }, { b: { c: true }, l: [false, true] }), { a: 1, b: { c: "***", d: "ok" }, l: ["x", "***"] });
  assert.equal(maskBy("secret", true), "***");
});

const STATE = {
  format_version: "1.0",
  values: {
    outputs: { pw: { sensitive: true, value: "hunter2", type: "string" }, name: { sensitive: false, value: "acme" } },
    root_module: {
      resources: [{ address: "random_password.db", type: "random_password", values: { result: "hunter2", length: 16 }, sensitive_values: { result: true } }],
      child_modules: [{ address: "module.m", resources: [{ address: "module.m.x.y", values: { secret_id: "s3cr3t", ok: "fine" }, sensitive_values: {} }] }],
    },
  },
};
test("show -json of a state: sensitive values and secret-named keys are masked", () => {
  const out = JSON.stringify(maskShow(STATE));
  assert.ok(!out.includes("hunter2"));
  assert.ok(!out.includes("s3cr3t"));
  assert.match(out, /"ok":"fine"/);
  assert.match(out, /"name":\{"sensitive":false,"value":"acme"\}/);
});
test("show -json of a plan: before and after values, outputs and sensitive variables are masked", () => {
  const plan = {
    variables: { pw: { value: "hunter2" }, env: { value: "dev" } },
    configuration: { root_module: { variables: { pw: { sensitive: true } } } },
    resource_changes: [{ address: "a.b", change: { actions: ["update"], before: { p: "old" }, after: { p: "new" }, before_sensitive: { p: true }, after_sensitive: { p: true } } }],
    output_changes: { o: { sensitive: true, before: "x", after: "y", actions: ["update"] } },
  };
  const out = JSON.stringify(maskShow(plan));
  for (const bad of ["hunter2", "\"old\"", "\"new\"", "\"x\"", "\"y\""]) assert.ok(!out.includes(bad), bad + out);
  assert.match(out, /"env":\{"value":"dev"\}/);
});
test("output -json masks sensitive outputs", () => {
  const o = maskOutputs({ a: { sensitive: true, value: "x" }, b: { sensitive: false, value: "y" } });
  assert.equal(o.a.value, "***");
  assert.equal(o.b.value, "y");
});

test("run() masks show -json and a named sensitive output through the real call path", async () => {
  const { tf } = fake({
    script: (bin, args) => {
      if (args.includes("show") && args.includes("-json")) return { code: 0, out: JSON.stringify(STATE), err: "" };
      if (args.includes("output")) return { code: 0, out: JSON.stringify(STATE.values.outputs), err: "" };
      return { code: 0, out: "ok", err: "" };
    },
  });
  const r = await tf.run("-chdir=infra/roots/acme-app", "show", "-json");
  assert.ok(!r.out.includes("hunter2"));
  const a = await tf.run("-chdir=infra/roots/acme-app", "output", "-json");
  assert.ok(!a.out.includes("hunter2"));
  assert.equal(JSON.parse(a.out).pw.value, "***");
  await assert.rejects(() => tf.run("-chdir=infra/roots/acme-app", "output", "-raw", "pw"), /sensitive/);
  const ok = await tf.run("-chdir=infra/roots/acme-app", "output", "-raw", "name");
  assert.equal(ok.out, "acme");
  const only = await tf.run("-chdir=infra/roots/acme-app", "output", "-json", "pw");
  assert.equal(only.out, '"***"');
});

test("diagnose names the problem a caller can act on", () => {
  assert.deepEqual(diagnose('The root module input variable "env" is not set, and has no default value.\nThe root module input variable "region" is not set'), { problem: "variables", missingVariables: ["env", "region"] });
  assert.equal(diagnose("Error: No valid credential sources found").problem, "credentials");
  assert.equal(diagnose("Error: failed to get shared config profile, dev").problem, "credentials");
  assert.equal(diagnose("ExpiredToken: The security token included in the request is expired").problem, "credentials");
  assert.equal(diagnose('The attribute "bucket" is required by the backend.').problem, "backend-config");
  assert.equal(diagnose("Error: Missing region value").problem, "backend-config");
  assert.equal(diagnose("Error: Backend initialization required, please run terraform init").problem, "not-initialized");
  assert.equal(diagnose("the lock file is read-only. Provider dependency changes detected").problem, "lockfile");
  assert.deepEqual(diagnose("boom"), {});
});

test("a failed run carries the problem, with secrets masked in its text", async () => {
  const { tf } = fake({ script: () => ({ code: 1, out: "", err: "Error: No valid credential sources found\nAWS_SECRET_ACCESS_KEY=abcd1234abcd1234abcd" }) });
  const r = await tf.run("-chdir=infra/roots/acme-app", "validate");
  assert.equal(r.code, 1);
  assert.equal(r.problem, "credentials");
  assert.ok(!r.err.includes("abcd1234abcd1234abcd"));
});

test("push() events never carry -var values", async () => {
  const events = [];
  const { makeTerraform } = await import("../terraform.mjs");
  const tf = makeTerraform({ workdir: "/nonexistent", push: (e) => events.push(e), executor: async () => ({ code: 0, out: "", err: "" }), stateRoot: "/tmp/tfkit-push", lookup: () => null, act: true });
  await tf.run("plan", "-var", "pw=hunter2", "-var=other=hunter3");
  const d = JSON.stringify(events);
  assert.ok(!d.includes("hunter2") && !d.includes("hunter3"), d);
});

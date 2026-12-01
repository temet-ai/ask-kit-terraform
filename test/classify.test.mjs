import test from "node:test";
import assert from "node:assert/strict";
import { classifyTf, classifyTool } from "../terraform.mjs";
import { fake } from "./helpers.mjs";

const READS = [
  ["version"], ["-version"], ["validate", "-json"], ["fmt", "-check"], ["fmt", "-check", "-recursive", "-diff"], ["fmt", "-write=false"], ["providers"], ["providers", "schema", "-json"],
  ["graph"], ["show", "-json"], ["show", "plan.tfplan"], ["output"], ["output", "-json"], ["output", "-raw", "x"], ["state", "list"], ["state", "show", "aws_s3_bucket.x"],
  ["workspace", "list"], ["workspace", "show"], ["metadata", "functions", "-json"], ["plan"], ["plan", "-destroy"], ["plan", "-refresh-only"], ["init", "-backend=false", "-lockfile=readonly"],
  ["init", "-lockfile=readonly"], ["-chdir=infra/roots/a", "plan"],
];
const CHANGES = [
  ["apply"], ["apply", "-auto-approve"], ["destroy", "-auto-approve"], ["import", "aws_s3_bucket.x", "id"], ["refresh"], ["taint", "a.b"], ["untaint", "a.b"], ["force-unlock", "123"],
  ["state", "mv", "a.b", "a.c"], ["state", "rm", "a.b"], ["state", "push", "x"], ["state", "replace-provider", "a", "b"],
  ["workspace", "new", "dev"], ["workspace", "delete", "dev"], ["workspace", "select", "dev"],
  ["init"], ["init", "-upgrade"], ["init", "-migrate-state", "-lockfile=readonly"], ["init", "-from-module=x"], ["init", "-backend=false"],
  ["get"], ["test"], ["providers", "lock"], ["providers", "mirror", "dir"], ["fmt"], ["fmt", "-recursive"], ["fmt", "-diff"], ["plan", "-generate-config-out=gen.tf"],
  ["somethingnew"],
];

test("reads are allowed without act", () => {
  for (const a of READS) {
    assert.equal(classifyTf(a).changing, false, a.join(" "));
    const { tf } = fake({ act: false });
    assert.doesNotThrow(() => tf.argv(a), a.join(" "));
  }
});

test("every acting verb is refused without act, allowed with it", () => {
  for (const a of CHANGES) {
    assert.equal(classifyTf(a).changing, true, a.join(" "));
    const off = fake({ act: false }).tf;
    assert.throws(() => off.argv(a), /not in this ask: .* changes things, and the caller did not ask for a change \(act: true\)/, a.join(" "));
    const on = fake({ act: true }).tf;
    assert.doesNotThrow(() => on.argv(a), a.join(" "));
  }
});

test("login, logout, console, -input=true and state pull are refused even with act", () => {
  const on = fake({ act: true }).tf;
  for (const a of [["login"], ["logout"], ["console"], ["state", "pull"], ["plan", "-input=true"], ["apply", "-input"], ["-install-autocomplete"], ["fmt", "-"], ["-foo", "plan"], []]) assert.throws(() => on.argv(a), /not allowed:/, a.join(" "));
  assert.throws(() => on.argv(["login"]), /person runs it/);
  assert.throws(() => on.argv(["state", "pull"]), /secrets/);
});

test("every command that can prompt gets -input=false, and nothing runs with a data folder inside the repository", () => {
  const { tf, state } = fake({ act: true });
  for (const v of ["init", "plan", "apply", "destroy", "import", "refresh"]) {
    const p = tf.argv(["-chdir=infra/roots/acme-app", v, ...(v === "init" ? ["-lockfile=readonly"] : [])]);
    assert.ok(p.args.includes("-input=false"), v);
    assert.equal(p.env.TF_INPUT, "0");
    assert.equal(p.env.TF_IN_AUTOMATION, "1");
    assert.ok(p.env.TF_DATA_DIR.startsWith(state), `data dir ${p.env.TF_DATA_DIR} is in the state folder`);
  }
});

test("plan writes only into the state folder and never locks", () => {
  const { tf, state } = fake();
  const p = tf.argv(["-chdir=infra/roots/acme-app", "plan"]);
  const out = p.args.find((x) => x.startsWith("-out="));
  assert.ok(out.slice(5).startsWith(state));
  assert.ok(p.args.includes("-lock=false"));
  assert.throws(() => tf.argv(["plan", "-out=plan.tfplan"]), /plan -out writes a file/);
  assert.doesNotThrow(() => tf.argv(["plan", `-out=${state}/x.tfplan`]));
});

test("the sorting of tflint and checkov", () => {
  assert.equal(classifyTool("tflint", ["--format", "json", "--chdir", "x"]).changing, false);
  assert.equal(classifyTool("tflint", ["--init"]).changing, false);
  assert.equal(classifyTool("tflint", ["--fix"]).changing, true);
  assert.throws(() => classifyTool("tflint", ["--langserver"]), /never ends/);
  assert.equal(classifyTool("checkov", ["-d", "x", "--baseline", "b"]).changing, false);
  for (const a of [["--create-baseline"], ["--output-file-path", "x"], ["-o", "sarif"], ["--output", "csv"], ["--download-external-modules", "true"]]) assert.equal(classifyTool("checkov", a).changing, true, a.join(" "));
  assert.throws(() => classifyTool("checkov", ["--bc-api-key", "x"]), /cloud service/);
  assert.throws(() => classifyTool("trivy", []), /not a tool this kit runs/);
});

test("tool() holds changes back without act and runs checkov from the state folder", async () => {
  const off = fake({ act: false });
  await assert.rejects(() => off.tf.tool("tflint", "--fix"), /not in this ask/);
  await assert.rejects(() => off.tf.tool("checkov", "--create-baseline"), /not in this ask/);
  await off.tf.tool("checkov", "-d", "x");
  assert.equal(off.calls.at(-1).cwd.startsWith(off.state), true);
  assert.equal(off.calls.at(-1).bin, "checkov");
});

test("checkov falls back to uvx, and to uv run when the repository pins it", async () => {
  const f = fake({ have: ["uvx"] });
  await f.tf.tool("checkov", "-d", "x");
  assert.deepEqual([f.calls.at(-1).bin, f.calls.at(-1).args[0]], ["uvx", "checkov"]);
  const g = fake({ have: [] });
  const r = await g.tf.tool("checkov", "-d", "x");
  assert.equal(r.code, 127);
});

test("TF_BIN picks the program: tofu when asked", async () => {
  const calls = [];
  const { makeTerraform } = await import("../terraform.mjs");
  const tf = makeTerraform({ bin: "tofu", workdir: "/nonexistent-ws", executor: async (b, a) => (calls.push(b), { code: 0, out: "{}", err: "" }), stateRoot: "/tmp/tfkit-tofu-state", lookup: () => null });
  await tf.run("version", "-json");
  assert.equal(calls[0], "tofu");
  assert.equal(tf.bin, "tofu");
  const none = makeTerraform({ workdir: "/x", executor: async () => ({}), stateRoot: "/tmp/tfkit-tofu-state", lookup: (n) => (n === "tofu" ? "/usr/bin/tofu" : null) });
  assert.equal(none.bin, "tofu");
});

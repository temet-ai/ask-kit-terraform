import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTerraform } from "../terraform.mjs";

export const FIXTURE = fileURLToPath(new URL("./fixtures/repo", import.meta.url));
export const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A terraform client over the fixture with a fake program: `script(bin, args, o)` answers each call; calls are recorded. */
export function fake({ act = false, workdir = FIXTURE, script = () => ({ code: 0, out: "", err: "" }), have = ["terraform", "tflint", "checkov"] } = {}) {
  const calls = [];
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "tfkit-"));
  const executor = async (bin, args, o) => {
    calls.push({ bin, args, env: o?.env, cwd: o?.cwd });
    return script(bin, args, o) ?? { code: 0, out: "", err: "" };
  };
  const tf = makeTerraform({ workdir, act, executor, stateRoot: state, lookup: (n) => (have.includes(n) ? `/usr/bin/${n}` : null) });
  return { tf, calls, state };
}

export const run = async (name, g, params) => (await import(`../scripts/${name}.mjs`)).default(g, params);

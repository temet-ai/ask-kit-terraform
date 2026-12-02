import { gate } from "../lib/gate.mjs";

export const meta = {
  purpose:
    "The check a pull request that changes Terraform must pass before it merges, in one call. Finds the roots and modules the branch changes against its base (and the roots that call a changed module), copies the committed tree to a temporary folder, and runs on each: fmt -check, init without a backend, the lock file against the committed one, validate, test, the repository's own per-unit checks, tflint, Checkov and Trivy. init, validate and test run with every cloud credential removed. Reads the repository's .ask-kit/terraform.json (bin, base, unitDirs, skipUnits, eachUnit, once, trivySeverity, parallel, advice); parameters override it. Fails (exit 1 from `ask-kit run`) with each failure's output and the list of what failed.",
  params: {
    base: "the branch the pull request merges into (default origin/main)",
    bin: "terraform or tofu (default: the repository's setting, else the kit's TF_BIN)",
    parallel: "how many units run at once after their inits (default 4)",
    fail: "false to return the result instead of failing (default true)",
    text: "false to return an object instead of the report (default true)",
  },
  returns: "the report as text, or {ok, base, bin, settings, units, failed:[label], text}",
  example: 'await scripts.run("gate", {})',
};

export default async function ({ terraform }, { base, bin, parallel, fail = true, text = true } = {}) {
  const r = await gate({ workdir: terraform.workdir, defaultBin: terraform.bin, base, bin, parallel: parallel == null ? undefined : Number(parallel) });
  if (fail && !r.ok) throw new Error(r.text);
  return text ? r.text : r;
}

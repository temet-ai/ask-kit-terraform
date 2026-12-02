#!/usr/bin/env node
// The pull request check (lib/gate.mjs) without ask-kit, for CI and for runs longer than an ask-kit shot
// allows. Run it from the repository: node bin/gate.mjs [base=origin/main] [bin=tofu] [parallel=4]
// It prints the report and exits 1 when a check fails. It needs only Node.js and the programs it runs.
import { gate } from "../lib/gate.mjs";

const o = {};
for (const a of process.argv.slice(2)) {
  const m = /^(base|bin|parallel)=(.*)$/s.exec(a);
  if (!m) {
    console.error(`unknown argument ${a}: use base=, bin= or parallel=`);
    process.exit(2);
  }
  o[m[1]] = m[1] === "parallel" ? Number(m[2]) : m[2];
}
const r = await gate({ workdir: process.cwd(), ...o });
console.log(r.text);
process.exitCode = r.ok ? 0 : 1;

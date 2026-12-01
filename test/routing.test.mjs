import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The manifest's `patterns` claim a question with no router model. Parse them as the host does (TOML literal strings).
const here = fileURLToPath(new URL("..", import.meta.url));
const toml = fs.readFileSync(path.join(here, "ask-kit.toml"), "utf8");
const block = toml.match(/^patterns = \[([\s\S]*?)^\]/m)[1];
const patterns = [...block.matchAll(/^\s*'([^']*)',?$/gm)].map((m) => new RegExp(m[1], "i"));
const claims = (q) => patterns.some((re) => re.test(q));

test("there are a few narrow patterns", () => assert.ok(patterns.length >= 3 && patterns.length <= 8));

const bench = JSON.parse(fs.readFileSync(path.join(here, "bench/questions.json"), "utf8")).questions.filter((q) => q.q);

test("the patterns claim every bench question and the usual phrasings", () => {
  for (const q of bench) assert.ok(claims(q.q), `terraform should claim: ${q.q}`);
  for (const q of [
    "which roots does this terraform repository have?",
    "what does the lock file of the terraform root pin?",
    "does the repo pass tflint?",
    "why does checkov fail on the bucket module?",
    "where is aws_s3_bucket.logs defined?",
    "who calls module.network, and where is it declared?",
    "what would a terraform plan change?",
    "which tofu providers are required?",
    "what is in modules/bucket/main.tf?",
    "which variables in the root have no default? it is a terraform root",
    "what does tofu state list show?",
  ]) assert.ok(claims(q), `terraform should claim: ${q}`);
});

test("the patterns leave other kits' questions, and past-work and commit ones", () => {
  for (const q of [
    "which commit changed the terraform module for the bucket?",
    "what did the last session do with terraform?",
    "which pull request fixed the terraform plan?",
    "which merge request changed main.tf?",
    "which containers are running?",
    "what is the status of the deploy?",
    "where is the router defined?",
    "which function parses the config?",
    "what did we decide about the module layout in the last session?",
    "is anything uncommitted or unpushed?",
    "which pipeline failed in CI and why?",
    "which cargo workspace crates depend on serde?",
  ]) assert.ok(!claims(q), `terraform should leave: ${q}`);
});

test("keywords name the tool, so the fallback does not catch generic words", () => {
  const kw = JSON.parse(toml.match(/^keywords = (\[.*\])$/m)[1].replace(/\\\\/g, "\\\\"));
  for (const k of kw) assert.ok(/terraform|tofu|tflint|checkov|tfstate|tfvars|lock/i.test(k), `keyword ${k} must name the tool`);
});

// Against the other kits' bench questions, when this folder sits beside them (the author's machine); skipped elsewhere.
const siblings = path.join(here, "..");
const others = fs.existsSync(siblings)
  ? fs
      .readdirSync(siblings)
      .filter((d) => /^ask-kit-/.test(d) && d !== "ask-kit-terraform")
      .map((d) => path.join(siblings, d, "bench/questions.json"))
      .filter((f) => fs.existsSync(f))
  : [];
test("the patterns claim none of the other kits' bench questions", { skip: others.length === 0 && "no sibling kits to check against" }, () => {
  let n = 0;
  for (const f of others) {
    for (const q of JSON.parse(fs.readFileSync(f, "utf8")).questions ?? []) {
      if (!q.q) continue;
      n++;
      assert.ok(!claims(q.q), `${path.basename(path.dirname(path.dirname(f)))} question claimed by terraform: ${q.q}`);
    }
  }
  assert.ok(n > 50);
});

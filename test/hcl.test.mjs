import test from "node:test";
import assert from "node:assert/strict";
import { parseHcl, objectAttrs, literal } from "../lib/hcl.mjs";
import { satisfies } from "../lib/tf.mjs";

test("blocks, labels, attributes and line numbers", () => {
  const items = parseHcl(`# comment\nvariable "a" {\n  type = string\n  default = "x\${var.b}"\n}\nresource "aws_s3_bucket" "b" { bucket = "q" }\n`);
  assert.equal(items.length, 2);
  assert.deepEqual([items[0].type, items[0].labels, items[0].line], ["variable", ["a"], 2]);
  assert.equal(items[0].items.find((x) => x.name === "default").expr, '"x${var.b}"');
  assert.deepEqual([items[1].labels, items[1].line], [["aws_s3_bucket", "b"], 6]);
});

test("heredocs, nested braces, strings holding braces and comments do not end a block early", () => {
  const items = parseHcl(`variable "a" {\n  description = <<-EOT\n    } { " not a close\n  EOT\n  type = string # trailing }\n  /* } */ default = "}"\n}\nvariable "b" {}\n`);
  assert.equal(items.length, 2);
  const a = items[0].items.map((x) => x.name);
  assert.deepEqual(a, ["description", "type", "default"]);
  assert.equal(items[1].labels[0], "b");
});

test("multi-line expressions and conditionals", () => {
  const items = parseHcl(`locals {\n  a = [1,\n    2]\n  b = var.x ? { k = 1 } : null\n  c = { for k, v in var.m : k => v }\n}\n`);
  const names = items[0].items.map((x) => x.name);
  assert.deepEqual(names, ["a", "b", "c"]);
  assert.match(items[0].items[0].expr, /^\[1,\s+2\]$/);
});

test("nested blocks and required_providers objects", () => {
  const [t] = parseHcl(`terraform {\n  required_providers {\n    aws = { source = "hashicorp/aws", version = "~> 5.0" }\n    random = "~> 3.0"\n  }\n  backend "s3" {}\n}\n`);
  const rp = t.items.find((x) => x.type === "required_providers");
  assert.equal(objectAttrs(rp.items[0].expr).version, '"~> 5.0"');
  assert.equal(literal(rp.items[1].expr), "~> 3.0");
  assert.equal(t.items.find((x) => x.type === "backend").labels[0], "s3");
});

test("literal() reads plain strings and numbers only", () => {
  assert.equal(literal('"a b"'), "a b");
  assert.equal(literal('"a${x}"'), null);
  assert.equal(literal("true"), "true");
  assert.equal(literal("var.x"), null);
});

test("an unterminated file does not hang or throw", () => {
  assert.doesNotThrow(() => parseHcl('resource "a" "b" {\n  x = "unterminated\n'));
  assert.doesNotThrow(() => parseHcl("{{{{ ]]]] ,,, ="));
});

test("version constraints", () => {
  assert.equal(satisfies("6.69.1", "~> 6.69"), true);
  assert.equal(satisfies("6.7.0", "~> 6.69"), false);
  assert.equal(satisfies("7.0.0", "~> 6.69"), false);
  assert.equal(satisfies("5.39.0", "~> 5.40"), false);
  assert.equal(satisfies("1.17.2", ">= 1.10"), true);
  assert.equal(satisfies("1.9.0", ">= 1.10, < 2"), false);
  assert.equal(satisfies("3.6.1", "~> 3.6.0"), true);
  assert.equal(satisfies("3.7.0", "~> 3.6.0"), false);
  assert.equal(satisfies("2.0.0", "= 2.0.0"), true);
  assert.equal(satisfies("2.0.1", "!= 2.0.1"), false);
  assert.equal(satisfies("x", ">= 1"), null);
});

/**
 * Spec for the production-build cache cleanup and the branch-delete report cleanup.
 *
 * These tests fail while a pull-request branch name or a deleted ref is spliced
 * into a `run` script. They pass once that value is only shell data.
 *
 * The harness follows actions/runner v2.338.2 (d1eb12d4b115c301201de27d667284e1a80f2ab5):
 * mixed `${{ }}` strings become format() arguments and the results are appended
 * with no shell escaping (TemplateReader.ParseScalar, Format.Append), `||` returns
 * the first truthy value (Operators/Or.cs, EvaluationResult.IsFalsy), and a `run`
 * step with no `shell` is `/bin/bash -e <file>` (ScriptHandler + ScriptHandlerHelpers
 * for shellCommand "sh"). Workflow and step env values are placed in the process
 * environment before that exec (JobExtension, ActionRunner).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const productionWorkflow = path.join(repoRoot, ".github/workflows/production-build-without-database.yml");
const pullRequestWorkflow = path.join(repoRoot, ".github/workflows/pr.yml");
const cleanupWorkflow = path.join(repoRoot, ".github/workflows/cleanup.yml");

const REPOSITORY = "PlanForgeConsulting/planforge-cal";

function parseWorkflow(source) {
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  let index = 0;

  function indentOf(line) {
    return line.match(/^ */)[0].length;
  }

  function parseBlock(minIndent) {
    if (index >= lines.length) return null;
    const line = lines[index];
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      index += 1;
      return parseBlock(minIndent);
    }
    if (indentOf(line) < minIndent) return null;
    if (line.trimStart().startsWith("- ")) return parseSequence(minIndent);
    return parseMapping(minIndent);
  }

  function parseSequence(minIndent) {
    const items = [];
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() === "" || line.trimStart().startsWith("#")) {
        index += 1;
        continue;
      }
      if (indentOf(line) < minIndent) break;
      if (indentOf(line) !== minIndent || !line.trimStart().startsWith("- ")) break;
      const rest = line.trimStart().slice(2);
      index += 1;
      if (rest === "") {
        items.push(parseBlock(minIndent + 2));
        continue;
      }
      if (rest.startsWith("- ") || /^[^:#]*:/.test(rest) === false && !rest.includes(":")) {
        items.push(parseScalar(rest));
        continue;
      }
      const child = {};
      const colon = rest.indexOf(":");
      const key = rest.slice(0, colon).trim();
      const inline = rest.slice(colon + 1).trim();
      child[key] = readValue(inline, minIndent + 2);
      absorbMapping(child, minIndent + 2);
      items.push(child);
    }
    return items;
  }

  function parseMapping(minIndent) {
    const mapping = {};
    absorbMapping(mapping, minIndent);
    return mapping;
  }

  function absorbMapping(mapping, minIndent) {
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() === "" || line.trimStart().startsWith("#")) {
        index += 1;
        continue;
      }
      if (indentOf(line) < minIndent) break;
      if (indentOf(line) !== minIndent || line.trimStart().startsWith("- ")) break;
      const trimmed = line.trim();
      const colon = trimmed.indexOf(":");
      if (colon === -1) break;
      const key = trimmed.slice(0, colon).trim();
      const inline = trimmed.slice(colon + 1).trim();
      index += 1;
      mapping[key] = readValue(inline, minIndent + 2);
    }
  }

  function readValue(inline, childIndent) {
    if (inline === "|" || inline === "|-" || inline === ">" || inline === ">-") {
      return readBlock(childIndent, inline.startsWith(">"));
    }
    if (inline === "") return parseBlock(childIndent);
    if (inline.startsWith("[") && inline.endsWith("]")) {
      return inline
        .slice(1, -1)
        .split(",")
        .map((part) => parseScalar(part.trim()))
        .filter((part) => part !== "");
    }
    return parseScalar(inline);
  }

  function readBlock(childIndent, fold) {
    const block = [];
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() === "") {
        block.push("");
        index += 1;
        continue;
      }
      if (indentOf(line) < childIndent) break;
      block.push(line);
      index += 1;
    }
    while (block.length > 0 && block[0] === "") block.shift();
    const contentIndent = block
      .filter((line) => line.trim() !== "")
      .reduce((min, line) => Math.min(min, indentOf(line)), Number.POSITIVE_INFINITY);
    const stripped = block.map((line) => (line === "" ? "" : line.slice(contentIndent)));
    const joined = stripped.join(fold ? " " : "\n");
    return joined.endsWith("\n") || joined === "" ? joined : `${joined}\n`;
  }

  function parseScalar(value) {
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      return value.slice(1, -1);
    }
    return value;
  }

  return parseBlock(0);
}

function splitTop(expression, operator) {
  const parts = [];
  let quote = "";
  let current = "";
  for (let i = 0; i < expression.length; i += 1) {
    const char = expression[i];
    if (quote) {
      current += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (expression.startsWith(operator, i)) {
      parts.push(current);
      current = "";
      i += operator.length - 1;
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.length > 1 ? parts.map((part) => part.trim()) : [expression.trim()];
}

function isTruthy(value) {
  if (value == null) return false;
  if (value === false) return false;
  if (value === "") return false;
  if (value === 0) return false;
  return true;
}

function abstractEqual(left, right) {
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function lookup(pathExpression, context) {
  const keys = pathExpression.split(".");
  let current = context;
  for (const key of keys) {
    if (current == null || typeof current !== "object" || !(key in current)) return null;
    current = current[key];
  }
  return current;
}

function evaluateExpression(expression, context) {
  let expr = expression.trim();
  if (expr.startsWith("${{") && expr.endsWith("}}")) expr = expr.slice(3, -2).trim();
  const orParts = splitTop(expr, "||");
  if (orParts.length > 1) {
    let last = null;
    for (const part of orParts) {
      last = evaluateExpression(part, context);
      if (isTruthy(last)) return last;
    }
    return last;
  }
  const notEqual = splitTop(expr, "!=");
  if (notEqual.length === 2) {
    return !abstractEqual(evaluateExpression(notEqual[0], context), evaluateExpression(notEqual[1], context));
  }
  const equal = splitTop(expr, "==");
  if (equal.length === 2) {
    return abstractEqual(evaluateExpression(equal[0], context), evaluateExpression(equal[1], context));
  }
  if ((expr.startsWith("'") && expr.endsWith("'")) || (expr.startsWith('"') && expr.endsWith('"'))) {
    return expr.slice(1, -1).replace(/''/g, "'");
  }
  if (expr.startsWith("secrets.")) return `placeholder-for-${expr.slice("secrets.".length)}`;
  if (expr.startsWith("vars.")) return `placeholder-for-${expr.slice("vars.".length)}`;
  if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(expr)) return lookup(expr, context);
  throw new Error(`Unsupported expression: ${expr}`);
}

function renderTemplate(input, context) {
  return String(input).replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_match, expression) => {
    const value = evaluateExpression(expression, context);
    return value == null ? "" : String(value);
  });
}

function evaluateEnv(envMap, context) {
  const rendered = {};
  if (envMap == null || typeof envMap !== "object" || Array.isArray(envMap)) return rendered;
  for (const [key, value] of Object.entries(envMap)) {
    rendered[key] = renderTemplate(value, context);
  }
  return rendered;
}

function findJob(workflow, jobName) {
  const job = workflow.jobs?.[jobName];
  assert.ok(job, `missing job ${jobName}`);
  return job;
}

function findStep(job, stepName) {
  const step = (job.steps ?? []).find((candidate) => candidate.name === stepName);
  assert.ok(step, `missing step ${stepName}`);
  return step;
}

function assertValidBranch(name) {
  const result = spawnSync("git", ["check-ref-format", `refs/heads/${name}`], { encoding: "utf8" });
  assert.equal(result.status, 0, `git rejected branch ${name}: ${result.stderr}`);
}

function writeStub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkFiles(full));
    else found.push(full);
  }
  return found;
}

function runBash(script, cwd, env) {
  const scriptPath = path.join(cwd, "step.sh");
  fs.writeFileSync(scriptPath, script);
  return spawnSync("/bin/bash", ["-e", scriptPath], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
}

function productionContext(branch, refName) {
  const workflow = parseWorkflow(fs.readFileSync(productionWorkflow, "utf8"));
  const job = findJob(workflow, "build");
  const step = findStep(job, "Delete old production build caches for this branch");
  const context = {
    github: {
      head_ref: branch,
      ref_name: refName,
      repository: REPOSITORY,
      token: "placeholder-for-github-token",
    },
    secrets: {},
    vars: {},
    steps: {
      "cache-check": { outputs: {} },
    },
  };
  return { workflow, job, step, context };
}

function runProductionCleanup(branch, refName = "main") {
  const { workflow, job, step, context } = productionContext(branch, refName);
  const condition = step.if ?? "true";
  const shouldRun = evaluateExpression(condition, context);
  assert.equal(typeof shouldRun, "boolean");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cache-cleanup-"));
  const bin = path.join(root, "bin");
  const work = path.join(root, "work");
  fs.mkdirSync(bin);
  fs.mkdirSync(work);
  const ghLog = path.join(root, "gh.log");
  writeStub(
    bin,
    "gh",
    `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.GH_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const [group, command] = process.argv.slice(2);
if (group === "extension") process.exit(0);
if (group === "actions-cache" && command === "list") {
  process.stdout.write("cache-key-1\\t1\\n");
  process.exit(0);
}
process.exit(0);
`,
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME ?? root,
    GH_LOG: ghLog,
    ...evaluateEnv(workflow.env, context),
    ...evaluateEnv(job.env, context),
    ...evaluateEnv(step.env, context),
    GITHUB_HEAD_REF: context.github.head_ref ?? "",
    GITHUB_REF_NAME: context.github.ref_name ?? "",
    GITHUB_REPOSITORY: context.github.repository,
  };
  let result = null;
  if (shouldRun) {
    const script = renderTemplate(step.run, context);
    result = runBash(script, work, env);
  }
  const calls = fs.existsSync(ghLog)
    ? fs
        .readFileSync(ghLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { root, work, env, result, calls, shouldRun };
}

function listInvocation(calls) {
  return calls.find((argv) => argv[0] === "actions-cache" && argv[1] === "list");
}

test("a quote in the pull request branch is data in the production cache cleanup", () => {
  const branch = 'z";>pwned$DATABASE_URL;echo"';
  assertValidBranch(branch);
  const run = runProductionCleanup(branch);
  assert.equal(run.shouldRun, true);
  assert.equal(run.env.DATABASE_URL, "placeholder-for-CI_DATABASE_URL");
  assert.equal(run.env.NEXTAUTH_SECRET, "placeholder-for-CI_NEXTAUTH_SECRET");
  assert.equal(run.env.STRIPE_PRIVATE_KEY, "placeholder-for-CI_STRIPE_PRIVATE_KEY");
  assert.equal(run.env.CALENDSO_ENCRYPTION_KEY, "placeholder-for-CI_CALENDSO_ENCRYPTION_KEY");
  assert.equal(run.env.GH_TOKEN, "placeholder-for-github-token");
  const injected = walkFiles(run.work).filter((file) => path.basename(file).includes("pwned"));
  assert.deepEqual(injected, []);
  const list = listInvocation(run.calls);
  assert.ok(list, "cache cleanup did not list caches for the branch");
  assert.equal(list[list.indexOf("--key") + 1], `prod-build-${branch}`);
  assert.equal(list[list.indexOf("-R") + 1], REPOSITORY);
});

test("command substitution in the pull request branch is data in the production cache cleanup", () => {
  const branch = "z$(>pwned$DATABASE_URL)";
  assertValidBranch(branch);
  const run = runProductionCleanup(branch);
  assert.equal(run.shouldRun, true);
  const injected = walkFiles(run.work).filter((file) => path.basename(file).includes("pwned"));
  assert.deepEqual(injected, []);
  const list = listInvocation(run.calls);
  assert.ok(list, "cache cleanup did not list caches for the branch");
  assert.equal(list[list.indexOf("--key") + 1], `prod-build-${branch}`);
});

test("a benign pull request branch remains the production cache key", () => {
  const branch = "feature/safe-name";
  assertValidBranch(branch);
  const run = runProductionCleanup(branch);
  const list = listInvocation(run.calls);
  assert.ok(list);
  assert.equal(list[list.indexOf("--key") + 1], "prod-build-feature/safe-name");
  assert.equal(run.result.status, 0, run.result.stderr);
});

test("an empty head ref falls back to the ref name as cache key data", () => {
  const run = runProductionCleanup("", "release/1.2");
  const list = listInvocation(run.calls);
  assert.ok(list);
  assert.equal(list[list.indexOf("--key") + 1], "prod-build-release/1.2");
});

test("pr.yml reaches the production build only after trust and ready-for-e2e, with secrets", () => {
  const source = fs.readFileSync(pullRequestWorkflow, "utf8");
  assert.match(source, /pull_request_target:/);
  assert.match(source, /needs:\s*\[trust-check\]/);
  assert.match(source, /needs\.trust-check\.outputs\.is-trusted == 'true'/);
  assert.match(source, /includes\('ready-for-e2e'\)/);
  const build = source.slice(source.indexOf("  build:\n"));
  assert.match(build, /production-build-without-database\.yml/);
  assert.match(build, /secrets:\s*inherit/);
  assert.match(build, /needs\.prepare\.outputs\.run-e2e == 'true'/);
  assert.match(build, /needs\.prepare\.outputs\.has-files-requiring-all-checks == 'true'/);
  const production = fs.readFileSync(productionWorkflow, "utf8");
  assert.match(production, /actions:\s*write/);
  for (const name of [
    "CI_DATABASE_URL",
    "CI_NEXTAUTH_SECRET",
    "CI_STRIPE_PRIVATE_KEY",
    "CI_CALENDSO_ENCRYPTION_KEY",
  ]) {
    assert.match(production, new RegExp(`secrets\\.${name}`));
  }
});

test("a deleted branch name is data in the report cleanup", () => {
  const branch = 'z";>pwned;echo"';
  assertValidBranch(branch);
  const workflow = parseWorkflow(fs.readFileSync(cleanupWorkflow, "utf8"));
  const job = findJob(workflow, "delete_reports");
  const check = findStep(job, "Check for workflow reports");
  const step = findStep(job, "Delete reports from repo for branch");
  const context = {
    github: { event: { ref: branch } },
    env: {},
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-cleanup-"));
  const bin = path.join(root, "bin");
  const work = path.join(root, "work");
  fs.mkdirSync(bin);
  fs.mkdirSync(work);
  const branchDir = path.join(work, "reports", branch);
  fs.mkdirSync(branchDir, { recursive: true });
  fs.writeFileSync(path.join(branchDir, "report.txt"), "report");
  fs.mkdirSync(path.join(work, "reports", "decoy"));
  fs.writeFileSync(path.join(work, "reports", "decoy", "keep.txt"), "keep");
  writeStub(
    bin,
    "git",
    `#!/bin/sh
exit 0
`,
  );
  const jobEnv = evaluateEnv(job.env, context);
  const githubEnv = path.join(root, "github.env");
  fs.writeFileSync(githubEnv, "");
  const checkEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME ?? root,
    GITHUB_ENV: githubEnv,
    ...jobEnv,
  };
  const checkResult = runBash(renderTemplate(check.run, context), work, checkEnv);
  assert.equal(checkResult.status, 0, checkResult.stderr);
  for (const line of fs.readFileSync(githubEnv, "utf8").split("\n")) {
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    context.env[line.slice(0, separator)] = line.slice(separator + 1);
  }
  assert.equal(context.env.BRANCH_REPORTS_EXIST, "true");
  assert.equal(evaluateExpression(step.if, context), true);
  const deleteEnv = {
    ...checkEnv,
    ...evaluateEnv(step.env, context),
    ...context.env,
  };
  runBash(renderTemplate(step.run, context), work, deleteEnv);
  const injected = walkFiles(work).filter((file) => path.basename(file).includes("pwned"));
  assert.deepEqual(injected, []);
  assert.equal(fs.existsSync(branchDir), false);
  assert.equal(fs.existsSync(path.join(work, "reports", "decoy", "keep.txt")), true);
});

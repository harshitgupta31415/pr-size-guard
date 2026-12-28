import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));

function runAction(lines, inputs = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pr-size-guard-"));
  try {
    const event = join(dir, "event.json");
    const output = join(dir, "output.txt");
    const summary = join(dir, "summary.md");
    writeFileSync(event, JSON.stringify({
      pull_request: { additions: lines - 1, deletions: 1, changed_files: 2 },
    }));
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("INPUT_")) delete env[key];
    }
    Object.assign(env, {
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ...inputs,
    });
    const result = spawnSync(process.execPath, [entry], { env, encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    const outputs = Object.fromEntries(
      readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map((line) => line.split("=")),
    );
    return {
      code: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      outputs,
      summary: readFileSync(summary, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const limits = { "INPUT_SOFT-LIMIT": "20", "INPUT_HARD-LIMIT": "50" };

for (const [lines, status, code] of [
  [20, "pass", 0],
  [21, "warn", 0],
  [30, "warn", 0],
  [50, "warn", 0],
  [51, "fail", 1],
  [60, "fail", 1],
]) {
  test(`runner input limits: ${lines} lines → ${status}`, () => {
    const result = runAction(lines, limits);
    assert.equal(result.code, code);
    assert.deepEqual(result.outputs, {
      "changed-lines": String(lines), size: "small", status,
    });
    assert.match(result.summary, /Soft limit: 20 · Hard limit: 50/);
    if (status === "warn") assert.match(result.stdout, /::warning title=Large pull request/);
    if (status === "fail") assert.match(result.stdout, /::error title=Oversized pull request/);
  });
}

test("report only warns without failing while preserving fail classification", () => {
  const result = runAction(1100, { "INPUT_FAIL-ON-HARD-LIMIT": "false" });
  assert.equal(result.code, 0);
  assert.deepEqual(result.outputs, { "changed-lines": "1100", size: "oversized", status: "fail" });
  assert.match(result.stdout, /::warning title=Oversized pull request/);
  assert.doesNotMatch(result.stdout, /::error/);
});

test("no input preserves defaults", () => {
  const result = runAction(550);
  assert.equal(result.code, 0);
  assert.equal(result.outputs.status, "warn");
  assert.match(result.summary, /Soft limit: 400 · Hard limit: 1000/);
});

test("inverted and nonnumeric runner input limits fail clearly", () => {
  for (const [inputs, message] of [
    [{ "INPUT_SOFT-LIMIT": "50", "INPUT_HARD-LIMIT": "20" }, /hard-limit must be greater/],
    [{ "INPUT_SOFT-LIMIT": "zero" }, /soft-limit must be a positive integer/],
  ]) {
    const result = runAction(30, inputs);
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
    assert.deepEqual(result.outputs, {});
  }
});

test("legacy underscore aliases still work for direct callers", () => {
  const result = runAction(60, { INPUT_SOFT_LIMIT: "20", INPUT_HARD_LIMIT: "50", INPUT_FAIL_ON_HARD_LIMIT: "false" });
  assert.equal(result.code, 0);
  assert.equal(result.outputs.status, "fail");
});

test("documented runner names take precedence over legacy aliases", () => {
  const result = runAction(60, {
    ...limits, "INPUT_FAIL-ON-HARD-LIMIT": "false",
    INPUT_SOFT_LIMIT: "400", INPUT_HARD_LIMIT: "1000", INPUT_FAIL_ON_HARD_LIMIT: "true",
  });
  assert.equal(result.code, 0);
  assert.equal(result.outputs.status, "fail");
  assert.match(result.stdout, /::warning title=Oversized pull request/);
});

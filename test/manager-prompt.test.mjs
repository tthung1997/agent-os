import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const prompt = readFileSync(
  new URL("../.github/agents/agent-os-manager.agent.md", import.meta.url),
  "utf8",
);

test("Manager estimates use prospective durable project calibration", () => {
  assert.match(
    prompt,
    /Apply the estimate calibration rubric below before calling `agent_os_draft_task`/,
  );
  assert.match(prompt, /current `agent_os_get_state` snapshot/);
  assert.match(prompt, /status is `done`/);
  assert.match(prompt, /canonical session's `started_at`/);
  assert.match(prompt, /at least three eligible tasks/);
  assert.match(prompt, /short, medium, and long bands/);
  assert.match(prompt, /33rd and 67th percentiles/);
  assert.match(prompt, /rounded up to the next 15 minutes/);
  assert.match(prompt, /label it `uncalibrated`/);
});

test("estimate calibration preserves historical records and human boundaries", () => {
  assert.match(prompt, /Apply calibration only while drafting a new task/);
  assert.match(prompt, /Never rewrite any existing task's estimate/);
  assert.match(prompt, /resulting draft remains `suggested`/);
  assert.match(
    prompt,
    /task approval, criterion amendments, and merge approval remain human decisions/,
  );
});

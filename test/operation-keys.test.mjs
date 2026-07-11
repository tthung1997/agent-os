import assert from "node:assert/strict";
import { test } from "node:test";
import { OperationKeyRegistry } from "../.github/extensions/agent-os-dashboard/operation-keys.js";

test("logical UI submissions retain their operation key until settled", () => {
  let sequence = 0;
  const registry = new OperationKeyRegistry(() => `uuid-${++sequence}`);
  const input = { taskId: "task-1", comment: "Fix this" };
  const first = registry.keyFor("human_comment", input);
  const retry = registry.keyFor("human_comment", {
    comment: "Fix this",
    taskId: "task-1",
  });
  assert.equal(retry, first);
  registry.clear("human_comment", input);
  assert.notEqual(registry.keyFor("human_comment", input), first);
});

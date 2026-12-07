import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAfter } from './check-fc0-read-canary.mjs';

test('FC0 production checker rejects write records and non-read child tasks', () => {
  const before = { operations: 2, latestTaskCreatedAt: 100 };
  const row = (n) => ({ task_id: `task-${n}`, run_id: `run-${n}`, status: 'succeeded', delivery_status: 'delivered',
    tool_use_count: 1, last_tool_name: 'jessica_read', created_at: 100 + n });
  const after = { operations: 2, active: null, tasks: [row(1), row(2), row(3)] };
  const completed = new Map(['status', 'capabilities', 'maintenance'].map((operation, index) =>
    [`run-${index + 1}`, { validated: true, visibleReply: true, operation }]));
  assert.deepEqual(checkAfter(before, after, completed), ['task-1', 'task-2', 'task-3']);
  assert.throws(() => checkAfter(before, { ...after, operations: 3 }, completed));
  assert.throws(() => checkAfter(before, { ...after, tasks: [row(1), { ...row(2), last_tool_name: 'jessica_execute' }, row(3)] }, completed));
  const missingValidation = new Map(completed);
  missingValidation.set('run-1', { validated: false, visibleReply: false });
  assert.throws(() => checkAfter(before, after, missingValidation), /parent completion validation/);
  const missingReply = new Map(completed);
  missingReply.set('run-1', { validated: true, visibleReply: false, operation: 'status' });
  assert.throws(() => checkAfter(before, after, missingReply), /visible parent reply/);
  const wrongOperation = new Map(completed);
  wrongOperation.set('run-3', { validated: true, visibleReply: true, operation: 'status' });
  assert.throws(() => checkAfter(before, after, wrongOperation), /operations differ/);
});

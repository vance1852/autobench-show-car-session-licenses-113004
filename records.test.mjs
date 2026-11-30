import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("许可可分项，车屏实配不同步且旧屏仍可能在用。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.notDeepEqual(records.events[1].want,records.events[3].functions);
  assert.ok(records.sessions[0].expires>records.events[2].at);
});

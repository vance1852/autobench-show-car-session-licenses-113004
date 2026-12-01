import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { buildTimeline, groupByChannel, groupBySession, parseStream, readSocket } from './wire.mjs';

test('分片拼接后按行解析，跨分片半条报文不丢失', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const all = [];
  for (const chunks of sessions) {
    const envelopes = parseStream(chunks);
    assert.equal(envelopes.length, 3);
    assert.ok(envelopes.every(e => e.channel === 'events' && e.record && typeof e.record.at === 'number'));
    all.push(...envelopes);
  }
  assert.equal(all.length, 6);
});

test('不完整末行被识别为错误，显式允许时可容忍', () => {
  const full = ['7b226368616e6e656c223a2278222c227265636f7264223a7b7d7d0a']; // {...}\n
  assert.equal(parseStream(full).length, 1);
  const cut = ['7b226368616e6e656c223a227822']; // 半截 JSON，无换行
  assert.throws(() => parseStream(cut), /不完整报文/);
  assert.equal(parseStream(cut, { allowTrailing: true }).length, 0);
});

test('按来源 session 与记录种类 channel 归类，顺序保持到达序', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const envelopes = sessions.flatMap(chunks => parseStream(chunks));
  const bySession = groupBySession(envelopes);
  assert.deepEqual([...bySession.keys()].sort(), ['S1', 'S2', 'staff']);
  assert.equal(bySession.get('S2').length, 3);
  const byChannel = groupByChannel(envelopes);
  assert.deepEqual([...byChannel.keys()], ['events']);
  assert.equal(byChannel.get('events').length, 6);
});

test('回环两次连接读取字节并构建统一时间线，迟到回执可追溯场次', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  let index = 0;
  const relay = createServer(socket => {
    for (const chunk of sessions[index++]) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    const connections = [];
    for (let i = 0; i < sessions.length; i++) {
      connections.push(await readSocket(port));
    }
    assert.equal(index, sessions.length);
    const timeline = buildTimeline(connections);
    assert.deepEqual(timeline.map(e => e.record.at), [7, 8, 8, 9, 10, 11]);
    // 最后一条：实退发生在 11，回执 12 才收到，且仍指向 old 场次。
    const stop = timeline[timeline.length - 1].record;
    assert.equal(stop.kind, 'observed-stop');
    assert.equal(stop.session, 'old');
    assert.equal(stop.received - stop.at, 1);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
});

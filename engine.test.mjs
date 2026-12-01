import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DemoOffice } from './engine.mjs';

async function loadRecords() {
  return JSON.parse(await readFile('fixtures/records.json', 'utf8'));
}

// 把夹具事件台账全部喂给引擎，返回各关键时刻的状态。
async function officeWithFixtureEvents() {
  const records = await loadRecords();
  const office = new DemoOffice(records);
  const snapshots = {};
  for (const event of records.events) {
    office.ingest(event);
    snapshots[event.at] = office;
  }
  return { records, office };
}

test('离线不缩短本地已领许可：旧屏离线下仍占席位，新屏图像申请被拒', async () => {
  const { office } = await officeWithFixtureEvents();
  // t=7 旧屏离线，t=8 新屏申请 audio+image（accepted 只受理）。
  const req = office.evaluateRequest('S2', ['audio', 'image'], 8);
  const audio = req.items.find(i => i.function === 'audio');
  const image = req.items.find(i => i.function === 'image');
  assert.equal(audio.grantable, true);
  assert.equal(image.grantable, false);
  assert.ok(image.reasons.some(r => r.startsWith('no-free-slot')));
  // S2 实配只有 audio，即便席位空了也开不了 image。
  assert.ok(image.reasons.includes('screen-missing-function'));
});

test('基础模式只需音频：图像被占时 basic 可办、full 不可办', async () => {
  const { office } = await officeWithFixtureEvents();
  const modes = office.availableModes('S2', 9);
  const full = modes.find(m => m.mode === 'full');
  const basic = modes.find(m => m.mode === 'basic');
  assert.equal(basic.runnable, true);
  assert.equal(full.runnable, false);
  const imageItem = full.items.find(i => i.function === 'image');
  assert.ok(imageItem.reasons.some(r => r.startsWith('no-free-slot')));
});

test('撤销只是发起：recall 后旧场次仍占用，直到 observed-stop 才实退', async () => {
  const records = await loadRecords();
  const office = new DemoOffice(records);
  office.ingest(records.events[0]); // S1 offline at 7
  office.ingest(records.events[2]); // staff recall old at 8
  assert.equal(office.sessionStateAt('old', 9), 'recalled');
  // 撤销已发但车端未采用：席位继续占用。
  assert.deepEqual(
    office.evaluateRequest('S2', ['image'], 10).items[0].reasons.filter(r => r.startsWith('no-free-slot')).length > 0,
    true,
  );
  office.ingest(records.events[5]); // observed-stop at 11, received 12
  assert.equal(office.sessionStateAt('old', 12), 'stopped');
  // 实退后图像席位释放，但 S2 本身没有图像能力，原因应只剩能力缺失而非席位。
  const after = office.evaluateRequest('S2', ['image'], 12).items[0];
  assert.equal(after.grantable, false);
  assert.ok(!after.reasons.some(r => r.startsWith('no-free-slot')));
  assert.ok(after.reasons.includes('screen-missing-function'));
});

test('read-active 观测到无能力/无席位的激活会记违规，且不会让 full 变可办', async () => {
  const { office } = await officeWithFixtureEvents();
  // t=9 S2 只激活 audio：合法，无违规。
  assert.equal(office.violations.filter(v => v.at <= 9).length, 0);
  // t=10 S2 激活 image：S2 无此能力且席位被旧屏占用。
  const v10 = office.violations.filter(v => v.at === 10);
  assert.equal(v10.length, 1);
  assert.equal(v10[0].function, 'image');
  assert.ok(v10[0].reasons.includes('screen-missing-function'));
  assert.ok(v10[0].reasons.some(r => r.startsWith('no-free-slot')));
  // 违规激活不改变模式判定。
  assert.equal(office.availableModes('S2', 10).find(m => m.mode === 'full').runnable, false);
});

test('迟到的实退回执只关闭旧场次，不影响新屏正在用的许可', async () => {
  const { office } = await officeWithFixtureEvents();
  // 给 S2 一个它确实能办的新场次（audio 有 2 席）。
  office.openSession({ id: 'new', screen: 'S2', uses: ['A'], expires: 30 });
  office.ingest({ device: 'S1', kind: 'observed-stop', session: 'old', at: 11, received: 12 });
  assert.equal(office.sessionStateAt('old', 12), 'stopped');
  assert.equal(office.sessionStateAt('new', 12), 'active');
  // 新场次在 t=20 仍占用音频席位并可继续。
  const report = office.sceneReport('S2', 20);
  assert.ok(report.occupancy.some(o => o.session === 'new'));
});

test('expires 到期后席位自然释放，无需 observed-stop', () => {
  const records = {
    car: { id: 'V', functions: ['image'] },
    screens: { S1: { functions: ['image'] } },
    licenses: [{ id: 'I', scope: 'V', function: 'image', slots: 1 }],
    sessions: [{ id: 's', screen: 'S1', uses: ['I'], expires: 15 }],
    program: { full: ['image'] },
  };
  const office = new DemoOffice(records);
  assert.equal(office.evaluateRequest('S1', ['image'], 14).items[0].grantable, false);
  assert.equal(office.evaluateRequest('S1', ['image'], 15).items[0].grantable, true);
  assert.equal(office.evaluateRequest('S1', ['image'], 16).items[0].grantable, true);
});

test('车端不支持的功能在屏端也办不了（车屏共同支持）', () => {
  const records = {
    car: { id: 'V', functions: ['audio'] },
    screens: { S9: { functions: ['audio', 'image'] } },
    licenses: [
      { id: 'A', scope: 'V', function: 'audio', slots: 1 },
      { id: 'I', scope: 'V', function: 'image', slots: 1 },
    ],
    sessions: [],
    program: { full: ['audio', 'image'], basic: ['audio'] },
  };
  const office = new DemoOffice(records);
  const image = office.evaluateRequest('S9', ['image'], 1).items[0];
  assert.equal(image.grantable, false);
  assert.ok(image.reasons.includes('car-missing-function'));
  assert.equal(office.availableModes('S9', 1).find(m => m.mode === 'basic').runnable, true);
});

test('新固件把全景讲解拆成图像/音频：只激活音频仍可办基础展示', () => {
  const records = {
    car: { id: 'V', functions: ['audio', 'image'] },
    screens: { S2: { functions: ['audio'] } },
    licenses: [
      { id: 'A', scope: 'V', function: 'audio', slots: 2 },
      { id: 'I', scope: 'V', function: 'image', slots: 1 },
    ],
    sessions: [],
    program: { full: ['audio', 'image'], basic: ['audio'] },
  };
  const office = new DemoOffice(records);
  // 版本实读：固件升级后屏端多出图像能力。
  office.ingest({ device: 'S2', kind: 'read-version', functions: ['audio', 'image'], version: 'fw-2.0', at: 3 });
  assert.deepEqual(office.sceneReport('S2', 4).screenFunctions, ['audio', 'image']);
  assert.equal(office.availableModes('S2', 4).find(m => m.mode === 'full').runnable, true);
  // 回退到只报音频实配时，基础模式仍可办，full 不可办。
  office.ingest({ device: 'S2', kind: 'read-version', functions: ['audio'], version: 'fw-1.9', at: 5 });
  const modes = office.availableModes('S2', 6);
  assert.equal(modes.find(m => m.mode === 'basic').runnable, true);
  assert.equal(modes.find(m => m.mode === 'full').runnable, false);
  // 版本实读是台账事件：重放到 t=4 时仍是双能力，历史判定不被后续回退改写。
  const replayed = office.replay(records, office.ledger);
  assert.equal(replayed.availableModes('S2', 4).find(m => m.mode === 'full').runnable, true);
  assert.deepEqual(replayed.sceneReport('S2', 4).screenFunctions, ['audio', 'image']);
});

test('降级释放席位，提前结束仍须等实退', async () => {
  const records = await loadRecords();
  const office = new DemoOffice(records);
  // 旧场次持有 I+A；降级放弃 image。
  const result = office.downgrade('old', ['image'], 9);
  assert.deepEqual(result.dropped, ['image']);
  assert.deepEqual(result.remaining, ['A']);
  assert.deepEqual(office.sceneReport('S1', 9).occupancy.find(o => o.session === 'old').uses, ['A']);
  // 降级是台账事件：重放后同样生效。
  const replayed = office.replay(records, office.ledger);
  assert.deepEqual(replayed.sceneReport('S1', 9).occupancy.find(o => o.session === 'old').uses, ['A']);
  // 图像席位此时已空（但 S2 无能力）。
  assert.ok(!office.evaluateRequest('S2', ['image'], 9).items[0].reasons.some(r => r.startsWith('no-free-slot')));
  // 提前结束 = recall，不立即释放。
  office.requestEarlyEnd('old', 10);
  assert.equal(office.sessionStateAt('old', 10), 'recalled');
  assert.ok(office.sceneReport('S2', 10).waitingForRealStop.includes('audio'));
});

test('换备车：不可转的试用项被拦下，可转许可放行', () => {
  const records = {
    car: { id: 'V', functions: ['audio', 'image'] },
    screens: { S2: { functions: ['audio', 'image'] } },
    licenses: [
      { id: 'I', scope: 'V', function: 'image', slots: 1, transferable: false },
      { id: 'A', scope: 'V', function: 'audio', slots: 2, transferable: true },
    ],
    sessions: [{ id: 's', screen: 'S2', uses: ['I', 'A'], expires: 40 }],
    program: { full: ['audio', 'image'] },
  };
  const office = new DemoOffice(records);
  office.registerCar({ id: 'VB', functions: ['audio', 'image'] });
  office.addLicense({ id: 'AB', scope: 'VB', function: 'audio', slots: 2 });
  const switched = office.switchCar('S2', 'VB', 10);
  assert.equal(switched.blocked.length, 1);
  assert.equal(switched.blocked[0].function, 'image');
  assert.equal(switched.blocked[0].reason, 'not-transferable');
  // 备台上图像没有 V 车范围的许可，音频有备台自己的许可。
  const req = office.evaluateRequest('S2', ['audio', 'image'], 11);
  assert.equal(req.items.find(i => i.function === 'audio').grantable, true);
  assert.equal(req.items.find(i => i.function === 'image').grantable, false);
});

test('场景报告给出可办模式、待真实退出项与剩余合法模式', async () => {
  const { office } = await officeWithFixtureEvents();
  const report = office.sceneReport('S2', 9);
  assert.equal(report.car, 'V');
  assert.deepEqual(report.screenFunctions, ['audio']);
  assert.ok(report.waitingForRealStop.includes('image'));
  assert.ok(report.waitingForRealStop.includes('audio'));
  const basic = report.modes.find(m => m.mode === 'basic');
  assert.equal(basic.runnable, true); // 先借剩下的合法模式
  assert.equal(report.violations.length, 0);
});

test('replay 不污染原实例，且可重放任意事件序列', async () => {
  const records = await loadRecords();
  const office = new DemoOffice(records);
  const copy = office.replay(records, records.events.slice(0, 3));
  assert.equal(copy.ledger.length, 3);
  assert.equal(office.ledger.length, 0);
  assert.equal(copy.sessionStateAt('old', 8), 'recalled');
  assert.equal(office.sessionStateAt('old', 8), 'active');
});

// 本地联调入口：
// 1) 经回环 TCP 重新传送 fixtures/wire.json 的分片字节（不连真实厂商/设备/授权服务）；
// 2) 重组分片、按行解析并构建统一时间线；
// 3) 喂入 DemoOffice，按 records.nextScene 的查询窗输出一场还能展示什么、
//    哪一项须待真实退出、能否先借剩下的合法模式。
//
// 用法：
//   node main.mjs            中文摘要
//   node main.mjs --json     机读 JSON
//   node main.mjs --at 12    只查某一时刻
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { readInput } from './input.mjs';
import { DemoOffice } from './engine.mjs';
import { buildTimeline, readSocket } from './wire.mjs';

async function transmitOverLoopback(wire) {
  let index = 0;
  const server = createServer(socket => {
    const chunks = wire[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const buffers = [];
    for (let i = 0; i < wire.length; i++) buffers.push(await readSocket(port));
    return buffers;
  } finally {
    server.close();
    await once(server, 'close');
  }
}

function summarize(report) {
  const lines = [];
  lines.push(`时刻 t=${report.at}｜屏 ${report.screen} 装在车 ${report.car ?? '(未挂载)'}`);
  lines.push(`  屏端实配: ${report.screenFunctions.join('、') || '无'}`);
  lines.push(`  车端实配: ${report.carFunctions.join('、') || '无'}`);
  for (const mode of report.modes) {
    const need = mode.required.join('+');
    lines.push(`  模式 ${mode.mode}（需 ${need}）: ${mode.runnable ? '可办' : '不可办'}`);
    for (const item of mode.items.filter(i => !i.grantable)) {
      lines.push(`    - ${item.function} 受阻: ${item.reasons.join('、')}`);
    }
  }
  if (report.waitingForRealStop.length > 0) {
    lines.push(`  须待真实退出（撤销/离线未被车端采用，仍占席位）: ${report.waitingForRealStop.join('、')}`);
  }
  const legal = report.modes.filter(m => m.runnable).map(m => m.mode);
  lines.push(`  可先借的合法模式: ${legal.join('、') || '无'}`);
  if (report.violations.length > 0) {
    for (const v of report.violations) {
      lines.push(`  违规实启 t=${v.at} ${v.function}: ${v.reasons.join('、')}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const folder = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'fixtures';
  const asJson = process.argv.includes('--json');

  const { records } = await readInput(folder);
  const wire = JSON.parse(await readFile(join(folder, 'wire.json'), 'utf8'));

  // 回环联调：两次 TCP 连接取回字节流，重组为时间线。
  const buffers = await transmitOverLoopback(wire);
  const timeline = buildTimeline(buffers);

  const office = new DemoOffice(records);
  for (const envelope of timeline) office.ingest(envelope.record);

  const queryScreen = 'S2';
  const atIndex = process.argv.indexOf('--at');
  const queryTimes = atIndex !== -1 ? [Number(process.argv[atIndex + 1])] : (records.nextScene ?? []);
  const reports = queryTimes.map(at => office.sceneReport(queryScreen, at));

  if (asJson) {
    console.log(JSON.stringify({ timeline: timeline.map(e => e.record), reports }, null, 2));
    return;
  }
  console.log(`回环收到 ${timeline.length} 条报文，时间线 t=${[...new Set(timeline.map(e => e.record.at))].join('、')}`);
  for (const report of reports) console.log('\n' + summarize(report));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

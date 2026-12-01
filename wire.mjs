// 线报重组与解析。
// 线上按 TCP 字节流分片，分片边界没有消息含义；每条报文为换行分隔的 UTF-8 JSON，
// 形如 {"channel":"events","session":"S2","record":{...}}。
import { connect } from 'node:net';

// 把若干十六进制分片拼成字节，再按换行切成报文对象。
// 跨分片的半条报文会被正确拼接；末尾不完整的行由调用方决定是否容忍。
export function parseStream(chunks, { allowTrailing = false } = {}) {
  const buffer = Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'hex')));
  const text = buffer.toString('utf8');
  const lines = text.split('\n');
  const trailing = lines.pop(); // 最后一个换行之后的内容；正常应为空串
  if (trailing.length > 0 && !allowTrailing) {
    throw new Error('报文流末尾缺少换行，存在不完整报文');
  }
  const envelopes = [];
  for (const line of lines) {
    if (line.length === 0) continue;
    let envelope;
    try {
      envelope = JSON.parse(line);
    } catch (cause) {
      throw new Error('单条报文不是合法 JSON: ' + line, { cause });
    }
    if (!envelope || typeof envelope !== 'object' || !envelope.channel || !envelope.record) {
      throw new Error('报文缺少 channel 或 record 字段: ' + line);
    }
    envelopes.push(envelope);
  }
  return envelopes;
}

// 按来源局部键 session 归类；同一来源的报文保持到达顺序。
export function groupBySession(envelopes) {
  const groups = new Map();
  for (const envelope of envelopes) {
    const key = envelope.session;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(envelope);
  }
  return groups;
}

// 按记录种类 channel 归类。
export function groupByChannel(envelopes) {
  const groups = new Map();
  for (const envelope of envelopes) {
    const key = envelope.channel;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(envelope);
  }
  return groups;
}

// 从一个回环 TCP 服务读取完整字节流，返回原始 Buffer（分片对调用方透明）。
export function readSocket(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    const chunks = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
  });
}

// 把多次连接读到的原始字节分别按行解析，再按 record.at 稳定排序得到统一时间线。
// at 相同的报文保持连接与连接内顺序（迟到回执因此可追溯到原场次）。
export function buildTimeline(connections) {
  const envelopes = [];
  connections.forEach((buffer, connectionIndex) => {
    const lines = buffer.toString('utf8').split('\n').filter(line => line.length > 0);
    lines.forEach((line, lineIndex) => {
      const envelope = JSON.parse(line);
      envelopes.push({ envelope, connectionIndex, lineIndex });
    });
  });
  envelopes.sort((a, b) => {
    const ta = a.envelope.record.at;
    const tb = b.envelope.record.at;
    if (ta !== tb) return ta - tb;
    if (a.connectionIndex !== b.connectionIndex) return a.connectionIndex - b.connectionIndex;
    return a.lineIndex - b.lineIndex;
  });
  return envelopes.map(entry => entry.envelope);
}

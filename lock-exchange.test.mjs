import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCase } from './src/load-case.mjs';
import { LockExchange, runCase } from './src/lock-exchange.mjs';

const bundled = fileURLToPath(new URL('./inputs/', import.meta.url));
const entry = fileURLToPath(new URL('./run-case.mjs', import.meta.url));

async function makeCase(t, data) {
  const dir = await mkdtemp(join(tmpdir(), 'lock-case-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'case.json'), JSON.stringify(data));
  return dir;
}

test('内置案例：短号相同不能证明换锁，交接以实体序号闭环', async () => {
  const data = await loadCase(bundled);
  const ex = runCase(data);
  const { outcomes } = ex;

  // 备用锁 S 已配给 A，回执不清时段不能改配 B。
  assert.equal(outcomes[3].status, 'denied');
  assert.match(outcomes[3].reason, /不能改配箱 B/);

  // field 可读 new 格式，回执清晰；dock 只读 old，回执不清并给出交付建议。
  assert.equal(outcomes[7].receipt.clear, true);
  assert.equal(outcomes[8].receipt.clear, false);
  assert.match(outcomes[8].receipt.advice.recommendation, /可经 field 线路交付/);
  assert.match(outcomes[8].receipt.advice.recommendation, /dock 无法核验 S/);
  assert.equal(outcomes[9].receipt.clear, true);

  // 旧锁 R 从线上消失不等于归还：回执中标注未确认。
  assert.match(outcomes[7].receipt.absent[0].note, /不能据此判定已拆下归还/);

  // 换锁状态：短号相同的两次扫描不作数，实体序号层面已换好且闭环。
  const swap = ex.swapStatus('A');
  assert.equal(swap.swapped, true);
  assert.equal(swap.closedLoop, true);
  assert.deepEqual(swap.currentValid, ['S']);
  assert.match(swap.note, /实体序号/);
  assert.match(swap.note, /短号相同/);

  // 可核实的箱子去向：A 最近在 field 可核；B 没有回执。
  assert.deepEqual(ex.whereabouts().A.lastVerified, { reader: 'field', seq: 10 });
  assert.match(ex.whereabouts().B.verdict, /无交付回执/);

  // 实际闭锁：A 由 S 闭锁，B 由基线锁 T 闭锁，全程无矛盾。
  assert.deepEqual(ex.actualLatched().A.validLocks, ['S']);
  assert.deepEqual(ex.actualLatched().B.validLocks, ['T']);
  assert.equal(ex.contradictions.length, 0);

  // R 已归还退出占用清单；S、T 仍在占用。
  const occ = ex.occupancy();
  assert.deepEqual(occ.occupied.map(l => l.serial), ['S', 'T']);
  assert.deepEqual(occ.inventory.map(l => l.serial), ['R']);
});

test('旧锁在 returned 之前始终留在占用清单', async () => {
  const data = await loadCase(bundled);
  const halfway = runCase({ ...data, events: data.events.slice(0, 7) }); // 到 remove R A 为止
  const r = halfway.occupancy().occupied.find(l => l.serial === 'R');
  assert.equal(r.state, 'removed');
  assert.match(r.where, /未确认归还/);
  const full = runCase(data);
  assert.ok(!full.occupancy().occupied.some(l => l.serial === 'R'));
});

test('短号冲突：身份只认实体序号，换锁结论不依赖短号', () => {
  const ex = runCase({
    locks: { X: { short: '9', format: 'old' }, Y: { short: '9', format: 'old' } },
    readers: { field: ['old'] },
    boxes: { C: { mode: 'continuous', current: 'X' } },
    slots: { C: 2 },
    events: [
      ['reserve', 'Y', 'C'],
      ['armed', 'Y'],
      ['mounted', 'Y', 'C', 2],
      ['latched', 'Y', 1],
      ['remove', 'X', 'C'],
      ['returned', 'X'],
    ],
  });
  // 两次扫描短号都是 9，但实测记录分别落在实体序号 X 与 Y 上。
  assert.equal(ex.locks.get('X').lastLatched.session, 0);
  assert.equal(ex.locks.get('Y').lastLatched.session, 1);
  const swap = ex.swapStatus('C');
  assert.equal(swap.swapped, true);
  assert.equal(swap.closedLoop, true);
  assert.match(swap.note, /短号相同的两次扫描不能证明锁已换好/);
  assert.deepEqual(ex.actualLatched().C.validLocks, ['Y']);
});

test('读取条件变化：旧会话记录不拼入当前判断', () => {
  const ex = runCase({
    locks: { M: { short: '1', format: 'old' }, N: { short: '2', format: 'old' } },
    readers: { field: ['old'] },
    boxes: { E: { mode: 'continuous', current: 'M' } },
    slots: { E: 2 },
    events: [
      ['latched', 'M', 1],
      ['reserve', 'N', 'E'],
      ['armed', 'N'],
      ['mounted', 'N', 'E', 2],
      ['latched', 'N', 2],
    ],
  });
  // 会话 2 成为当前读取条件后，M 的会话 1 实测转为过期。
  const status = ex.boxStatus('E');
  assert.equal(status.session, 2);
  assert.equal(status.locks.find(l => l.serial === 'M').latched.fresh, false);
  assert.equal(status.locks.find(l => l.serial === 'N').latched.fresh, true);
  assert.deepEqual(status.validLocks, ['N']);

  // 拆下 N 后只剩旧会话证据：continuous 箱口暂停交付，重新实测后恢复。
  ex.apply(['remove', 'N', 'E']);
  assert.equal(ex.boxStatus('E').locked, false);
  assert.equal(ex.boxStatus('E').paused, true);
  assert.equal(ex.apply(['handoff', 'E', 'field']).status, 'paused');
  ex.apply(['latched', 'M', 2]);
  assert.equal(ex.boxStatus('E').locked, true);
  assert.equal(ex.boxStatus('E').paused, false);
  assert.equal(ex.apply(['handoff', 'E', 'field']).status, 'ok');

  // 旧会话迟到的报告只存档，不覆盖当前判断。
  const before = ex.locks.get('M').latchedReports.length;
  const late = ex.apply(['latched', 'M', 1]);
  assert.match(late.note, /仅存档/);
  assert.equal(ex.locks.get('M').lastLatched.session, 2);
  assert.equal(ex.locks.get('M').latchedReports.length, before + 1);
});

test('continuous 箱口：失去有效闭锁即暂停交付，恢复后自动解除', () => {
  const ex = runCase({
    locks: { G: { short: '1', format: 'old' }, H: { short: '2', format: 'old' } },
    readers: { field: ['old'] },
    boxes: { F: { mode: 'continuous', current: 'G' } },
    slots: { F: 2 },
    events: [
      ['reserve', 'H', 'F'],
      ['armed', 'H'],
      ['mounted', 'H', 'F', 2], // 未实测闭锁
      ['remove', 'G', 'F'], // 此刻箱口无有效闭锁
    ],
  });
  assert.equal(ex.contradictions.length, 1);
  assert.equal(ex.contradictions[0].kind, 'continuous-unlocked');
  assert.equal(ex.contradictions[0].active, true);
  assert.equal(ex.apply(['handoff', 'F', 'field']).status, 'paused');
  ex.apply(['latched', 'H', 1]);
  assert.equal(ex.contradictions[0].active, false);
  const ok = ex.apply(['handoff', 'F', 'field']);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.receipt.clear, true);
});

test('witness 箱口：见证下短时打开被记录，打开期间不能交付', () => {
  const ex = runCase({
    locks: { P: { short: '1', format: 'old' }, Q: { short: '2', format: 'new' } },
    readers: { field: ['old', 'new'] },
    boxes: { W: { mode: 'witness', current: 'P' } },
    slots: { W: 1 },
    events: [
      ['reserve', 'Q', 'W'], // 1
      ['armed', 'Q'], // 2
      ['remove', 'P', 'W'], // 3 打开窗口开始
    ],
  });
  assert.equal(ex.contradictions.length, 0); // 见证打开不算矛盾
  assert.equal(ex.boxStatus('W').locked, false);
  assert.match(ex.apply(['handoff', 'W', 'field']).reason, /无锁/); // 4
  ex.apply(['mounted', 'Q', 'W', 1]); // 5 挂入但未实测
  assert.match(ex.apply(['handoff', 'W', 'field']).reason, /无有效闭锁/); // 6
  ex.apply(['latched', 'Q', 1]); // 7 窗口闭合
  assert.deepEqual(ex.boxStatus('W').openWindows, [{ from: 3, to: 7 }]);
  assert.equal(ex.apply(['handoff', 'W', 'field']).receipt.clear, true); // 8
  ex.apply(['returned', 'P']); // 9
  const swap = ex.swapStatus('W');
  assert.equal(swap.swapped, true);
  assert.equal(swap.closedLoop, true);
});

test('witness 箱口演练结束时仍未闭合的打开窗口会被标记', () => {
  const ex = runCase({
    locks: { P: { short: '1', format: 'old' } },
    readers: { field: ['old'] },
    boxes: { W: { mode: 'witness', current: 'P' } },
    events: [['remove', 'P', 'W']],
  });
  assert.equal(ex.boxStatus('W').openWindow.since, 1);
  assert.match(ex.boxStatus('W').openWindow.note, /需现场确认/);
});

test('备用锁已用于一箱，回执不清时段不能改配别箱，归还后才可', () => {
  const ex = runCase({
    locks: {
      UG: { short: '1', format: 'old' }, UH: { short: '2', format: 'old' },
      U: { short: '3', format: 'old' },
    },
    readers: { field: ['old'] },
    boxes: { G: { mode: 'witness', current: 'UG' }, H: { mode: 'witness', current: 'UH' } },
    slots: { G: 2, H: 1 },
    events: [
      ['reserve', 'U', 'G'],
      ['ask', 'H', 'U'], // 已配给 G，拒绝
      ['mounted', 'U', 'G', 2],
      ['remove', 'U', 'G'], // 拆下未归还
      ['ask', 'H', 'U'], // 回执不清，仍拒绝
      ['returned', 'U'],
      ['ask', 'H', 'U'], // 归还后可配给
    ],
  });
  const statuses = ex.outcomes.map(o => o.status);
  assert.deepEqual(statuses, ['ok', 'denied', 'ok', 'ok', 'denied', 'ok', 'ok']);
  assert.match(ex.outcomes[4].reason, /回执不清时段不能改配箱 H/);
  assert.equal(ex.locks.get('U').reservedFor, 'H');
});

test('同箱状态矛盾：保留原始报告，只暂停相关交付', () => {
  const ex = runCase({
    locks: {
      L1: { short: '1', format: 'old' }, L2: { short: '2', format: 'old' },
      L3: { short: '3', format: 'old' }, L4: { short: '4', format: 'old' },
      L5: { short: '5', format: 'old' },
    },
    readers: { field: ['old'] },
    boxes: {
      J1: { mode: 'continuous', current: 'L1' },
      J2: { mode: 'continuous', current: 'L2' },
      J3: { mode: 'continuous', current: 'L3' },
    },
    events: [
      ['mounted', 'L4', 'J1', 1], // 位 1 已挂 L1：矛盾
      ['remove', 'L5', 'J2'], // L5 并未挂在 J2：矛盾
    ],
  });
  assert.deepEqual(ex.contradictions.map(c => c.kind), ['slot-conflict', 'remove-not-mounted']);
  assert.equal(ex.apply(['handoff', 'J1', 'field']).status, 'paused');
  assert.equal(ex.apply(['handoff', 'J2', 'field']).status, 'paused');
  // 只暂停相关交付：J3 不受影响。
  assert.equal(ex.apply(['handoff', 'J3', 'field']).status, 'ok');
  // 原始报告保留在箱口日志中，供理解矛盾。
  const log = ex.boxLog('J1');
  assert.equal(log[0].status, 'contradiction');
  assert.deepEqual(log[0].event, ['mounted', 'L4', 'J1', 1]);
  // 已归还库存的锁又被报告挂入：矛盾。
  ex.apply(['reserve', 'L5', 'J3']);
  ex.apply(['returned', 'L5']);
  const bad = ex.apply(['mounted', 'L5', 'J3', 1]);
  assert.equal(bad.status, 'contradiction');
  assert.match(bad.reason, /已物理收回库存/);
  assert.equal(ex.apply(['handoff', 'J3', 'field']).status, 'paused');
});

test('可装载新箱口、锁和合成读头，演练中途也能加入', () => {
  const ex = new LockExchange();
  ex.loadLock('P', { short: '1', format: 'old' });
  ex.loadLock('Q', { short: '2', format: 'new' });
  ex.loadReader('dock', ['old']);
  ex.loadReader('field', ['old', 'new']);
  ex.loadBox('W', { mode: 'witness', slots: 1, current: 'P' });
  // 见证替换演练。
  for (const event of [
    ['reserve', 'Q', 'W'], ['armed', 'Q'], ['remove', 'P', 'W'],
    ['mounted', 'Q', 'W', 1], ['latched', 'Q', 1], ['returned', 'P'],
  ]) ex.apply(event);
  assert.equal(ex.swapStatus('W').closedLoop, true);
  // 演练中途装载新箱口与锁：continuous 空箱口立即暴露无有效闭锁。
  ex.loadBox('X', { mode: 'continuous', slots: 2 });
  assert.equal(ex.boxStatus('X').paused, true);
  ex.loadLock('Z', { short: '3', format: 'new' });
  ex.apply(['reserve', 'Z', 'X']);
  ex.apply(['armed', 'Z']);
  ex.apply(['mounted', 'Z', 'X', 1]);
  ex.apply(['latched', 'Z', 9]);
  assert.equal(ex.boxStatus('X').paused, false);
  assert.deepEqual(ex.actualLatched().X.validLocks, ['Z']);
  // 新锁格式只有 field 可读：交付建议指明线路。
  assert.match(ex.deliveryAdvice('X').recommendation, /可经 field 线路交付/);
  assert.match(ex.deliveryAdvice('X').recommendation, /dock 无法核验 Z/);
});

test('没有线路能核验在箱锁时，交付建议要求另行确认', () => {
  const ex = runCase({
    locks: { K: { short: '1', format: 'new' } },
    readers: { dock: ['old'] },
    boxes: { V: { mode: 'witness', current: 'K' } },
    events: [],
  });
  assert.match(ex.deliveryAdvice('V').recommendation, /必须另行确认/);
  const handoff = ex.apply(['handoff', 'V', 'dock']);
  assert.equal(handoff.receipt.clear, false);
  assert.match(ex.whereabouts().V.verdict, /不可核/);
});

test('案例文件校验：坏资料报错并指出文件名与原因', async t => {
  const base = {
    locks: { L: { short: '1', format: 'old' } },
    readers: { r: ['old'] },
    boxes: { B: { mode: 'witness', current: 'L' } },
    slots: { B: 1 },
    events: [],
  };
  const variants = [
    [{ ...base, boxes: { B: { mode: 'sideways', current: 'L' } } }, /continuous 或 witness/],
    [{ ...base, boxes: { B: { mode: 'witness', current: 'ZZ' } } }, /未在 locks 中装载/],
    [{ ...base, slots: { ZZ: 1 } }, /未在 boxes 中装载/],
    [{ ...base, readers: { r: ['old', 'ghost'] } }, /没有任何锁使用/],
    [{ ...base, events: [['teleport', 'L']] }, /未知/],
    [{ ...base, events: [['mounted', 'L', 'B', 9]] }, /物理位/],
    [{ ...base, events: [['latched', 'L', -1]] }, /会话号/],
    [{ ...base, events: 'oops' }, /events 应为数组/],
  ];
  for (const [data, pattern] of variants) {
    const dir = await makeCase(t, data);
    await assert.rejects(loadCase(dir), error => {
      assert.match(error.message, /case\.json/);
      assert.match(error.message, pattern);
      return true;
    });
  }
  const good = await makeCase(t, base);
  assert.deepEqual((await loadCase(good)).boxes.B.mode, 'witness');
});

test('命令行入口：输出完整报告，任意工作目录可用，坏目录报错', async t => {
  const got = spawnSync(process.execPath, [entry], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.equal(report.outcomes.length, 11);
  assert.equal(report.boxes.A.swap.closedLoop, true);
  assert.equal(report.boxes.A.whereabouts.lastVerified.reader, 'field');
  assert.ok(report.boxes.A.log.length > 0);

  const empty = await mkdtemp(join(tmpdir(), 'lock-empty-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const bad = spawnSync(process.execPath, [entry, empty], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /case\.json/);
});

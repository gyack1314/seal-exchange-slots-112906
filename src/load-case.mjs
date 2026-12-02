// 装载并校验换锁案例文件（默认 <资料目录>/case.json）。
// 案例文件是不可信资料：一律按文本读入、JSON.parse 后逐项校验，不作为代码加载。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EVENT_KINDS } from './lock-exchange.mjs';

const decode = new TextDecoder('utf-8', { fatal: true });

export async function loadCase(directory, name = 'case.json') {
  let text;
  try {
    text = decode.decode(await readFile(join(directory, name)));
  } catch (error) {
    throw new Error(`${name}：${error.message}`, { cause: error });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${name}：JSON 解析失败：${error.message}`, { cause: error });
  }
  try {
    validateCase(data);
  } catch (error) {
    throw new Error(`${name}：${error.message}`, { cause: error });
  }
  return data;
}

export function validateCase(data) {
  if (data === null || Array.isArray(data) || typeof data !== 'object') {
    throw new Error('案例应为 JSON 对象');
  }
  const { locks = {}, readers = {}, boxes = {}, slots = {}, events = [] } = data;

  if (Array.isArray(locks) || typeof locks !== 'object' || locks === null) throw new Error('locks 应为对象');
  for (const [serial, spec] of Object.entries(locks)) {
    if (!serial) throw new Error('锁的实体序号不能为空');
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`锁 ${serial} 的描述应为对象`);
    if (typeof spec.short !== 'string' || !spec.short) throw new Error(`锁 ${serial} 缺少广播短号 short`);
    if (typeof spec.format !== 'string' || !spec.format) throw new Error(`锁 ${serial} 缺少格式 format`);
  }

  if (Array.isArray(readers) || typeof readers !== 'object' || readers === null) throw new Error('readers 应为对象');
  for (const [name, formats] of Object.entries(readers)) {
    if (!name) throw new Error('读头名称不能为空');
    if (!Array.isArray(formats) || !formats.length || formats.some(f => typeof f !== 'string' || !f)) {
      throw new Error(`读头 ${name} 应给出非空的可读格式列表`);
    }
    for (const format of formats) {
      if (!Object.values(locks).some(l => l.format === format)) {
        throw new Error(`读头 ${name} 声明的格式 ${format} 没有任何锁使用`);
      }
    }
  }

  if (Array.isArray(boxes) || typeof boxes !== 'object' || boxes === null) throw new Error('boxes 应为对象');
  for (const [id, spec] of Object.entries(boxes)) {
    if (!id) throw new Error('箱口编号不能为空');
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`箱口 ${id} 的描述应为对象`);
    if (spec.mode !== 'continuous' && spec.mode !== 'witness') {
      throw new Error(`箱口 ${id} 的换锁方式应为 continuous 或 witness`);
    }
    if (spec.current !== null && spec.current !== undefined && !(spec.current in locks)) {
      throw new Error(`箱口 ${id} 的当前锁 ${spec.current} 未在 locks 中装载`);
    }
  }

  if (Array.isArray(slots) || typeof slots !== 'object' || slots === null) throw new Error('slots 应为对象');
  for (const [id, n] of Object.entries(slots)) {
    if (!(id in boxes)) throw new Error(`slots 中的箱口 ${id} 未在 boxes 中装载`);
    if (!Number.isInteger(n) || n < 1) throw new Error(`箱口 ${id} 的物理位数应为正整数`);
  }

  if (!Array.isArray(events)) throw new Error('events 应为数组');
  events.forEach((event, index) => validateEvent(event, index, { locks, readers, boxes, slots }));
}

const ARITY = {
  reserve: 3, armed: 2, latched: 3, ask: 3, mounted: 4, remove: 3, handoff: 3, returned: 2,
};

function validateEvent(event, index, { locks, readers, boxes, slots }) {
  const at = `事件 ${index + 1}`;
  if (!Array.isArray(event) || !event.length) throw new Error(`${at} 应为非空数组`);
  const [kind, a, b, c] = event;
  if (!EVENT_KINDS.includes(kind)) throw new Error(`${at} 类型 ${String(kind)} 未知，可用：${EVENT_KINDS.join('、')}`);
  if (event.length !== ARITY[kind]) throw new Error(`${at}（${kind}）应有 ${ARITY[kind]} 个元素`);
  const needLock = s => { if (!(s in locks)) throw new Error(`${at} 引用了未装载的锁 ${String(s)}`); };
  const needBox = id => { if (!(id in boxes)) throw new Error(`${at} 引用了未装载的箱口 ${String(id)}`); };
  const needReader = name => { if (!(name in readers)) throw new Error(`${at} 引用了未装载的读头 ${String(name)}`); };
  switch (kind) {
    case 'reserve': needLock(a); needBox(b); break;
    case 'armed': needLock(a); break;
    case 'latched':
      needLock(a);
      if (!Number.isInteger(b) || b < 0) throw new Error(`${at} 的会话号应为非负整数`);
      break;
    case 'ask': needBox(a); needLock(b); break;
    case 'mounted': {
      needLock(a); needBox(b);
      const max = slots[b] ?? 1;
      if (!Number.isInteger(c) || c < 1 || c > max) throw new Error(`${at} 的物理位应为 1..${max}`);
      break;
    }
    case 'remove': needLock(a); needBox(b); break;
    case 'handoff': needBox(a); needReader(b); break;
    case 'returned': needLock(a); break;
  }
}

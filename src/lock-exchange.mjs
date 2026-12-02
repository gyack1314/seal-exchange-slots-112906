// 试验箱可复用电子锁的本地换锁交接状态机。
//
// 核心原则（与 README 一致）：
// - 锁的身份以实体序号 serial 为准；广播短号 short 可冲突，两次扫描短号相同不能证明锁已换好。
// - armed 是下达给锁的命令；latched 是闭锁实测，按读取会话 session 归档。
//   读取条件变化（出现更新的会话）后，旧会话记录只存档，不拼入当前判断。
// - mounted / remove 描述锁真实挂在何处；只有 returned 才代表库存物理收回。
//   旧锁从线上消失不等于已拆下归还，未 returned 前始终留在占用清单。
// - continuous 箱口任何时候都要至少保留一把有效闭锁（已布防 + 当前会话实测闭锁）；
//   witness 箱口可在现场见证下短时打开，打开窗口会被记录。
// - 交付回执按读头可读的锁格式判定清晰度；备用锁格式只在特定读头可读时，
//   回执必须说明当前线路可以如何交付或必须另行确认。
// - 同箱状态出现矛盾时，保留理解所需的原始报告，只暂停相关箱口的交付，其余箱口不受影响。

export const EVENT_KINDS = ['reserve', 'armed', 'latched', 'ask', 'mounted', 'remove', 'handoff', 'returned'];

const LOCK_STATES = ['stock', 'reserved', 'mounted', 'removed', 'returned'];

export class LockExchange {
  constructor() {
    this.locks = new Map(); // serial -> lock
    this.readers = new Map(); // name -> {name, formats}
    this.boxes = new Map(); // id -> box
    this.seq = 0; // 事件序号，从 1 开始
    this.outcomes = []; // 每个事件的处理结果
    this.contradictions = []; // 矛盾记录（含可恢复的 continuous 解锁）
    this.logs = new Map(); // boxId -> 原始报告 [{seq, event, note?}]
  }

  // ---- 装载：新箱口、锁和合成读头 ----

  loadLock(serial, spec = {}) {
    if (typeof serial !== 'string' || !serial) throw new Error('锁的实体序号应为非空字符串');
    if (this.locks.has(serial)) throw new Error(`锁 ${serial} 重复装载`);
    const { short, format } = spec;
    if (typeof short !== 'string' || !short) throw new Error(`锁 ${serial} 缺少广播短号 short`);
    if (typeof format !== 'string' || !format) throw new Error(`锁 ${serial} 缺少格式 format`);
    this.locks.set(serial, {
      serial, short, format,
      armed: false, // armed 是命令，需显式下达（装载为箱口当前锁的除外）
      state: 'stock', // stock | reserved | mounted | removed | returned
      reservedFor: null,
      mount: null, // {box, slot}
      lastBox: null, // 最近一次真实挂入的箱口
      latchedReports: [], // 全部实测闭锁原始报告 [{session, seq, baseline?}]
      lastLatched: null, // 当前采用的实测（会话号最大者）
      history: [], // 涉及该锁的原始事件 [{seq, event}]
    });
  }

  loadReader(name, formats) {
    if (typeof name !== 'string' || !name) throw new Error('读头名称应为非空字符串');
    if (this.readers.has(name)) throw new Error(`读头 ${name} 重复装载`);
    if (!Array.isArray(formats) || !formats.length || formats.some(f => typeof f !== 'string' || !f)) {
      throw new Error(`读头 ${name} 应给出非空的可读格式列表`);
    }
    this.readers.set(name, { name, formats: [...new Set(formats)] });
  }

  loadBox(id, spec = {}) {
    if (typeof id !== 'string' || !id) throw new Error('箱口编号应为非空字符串');
    if (this.boxes.has(id)) throw new Error(`箱口 ${id} 重复装载`);
    const { mode, current = null } = spec;
    const slots = spec.slots ?? 1;
    if (mode !== 'continuous' && mode !== 'witness') {
      throw new Error(`箱口 ${id} 的换锁方式应为 continuous 或 witness`);
    }
    if (!Number.isInteger(slots) || slots < 1) throw new Error(`箱口 ${id} 的物理位数应为正整数`);
    const box = {
      id, mode, slots,
      mounts: new Map(), // slot -> serial
      session: null, // 当前读取会话（单调不减；null 表示尚无实测）
      initialCurrent: current, // 装载基线锁，用于判断换锁状态
      receipts: [], // 交付回执
      lastVerified: null, // 最近一次清晰回执 {reader, seq}
      sticky: [], // 不可自动恢复的矛盾
      invariantSince: null, // continuous 解锁起始事件序号
      invariantRef: null,
      openSince: null, // witness 打开窗口起点
      openWindows: [], // 已闭合的见证打开窗口 [{from, to}]
    };
    this.boxes.set(id, box);
    if (current != null) {
      const lock = this.locks.get(current);
      if (!lock) throw new Error(`箱口 ${id} 的当前锁 ${current} 未装载`);
      if (lock.state !== 'stock') throw new Error(`箱口 ${id} 的当前锁 ${current} 已被占用`);
      // 装载即断言基线：该锁挂在 1 位、已布防、会话 0 实测闭锁。
      lock.armed = true;
      lock.state = 'mounted';
      lock.mount = { box: id, slot: 1 };
      lock.lastBox = id;
      lock.lastLatched = { session: 0, seq: 0, baseline: true };
      lock.latchedReports.push(lock.lastLatched);
      box.mounts.set(1, current);
      box.session = 0;
    }
    this._refreshBox(id, this.seq);
  }

  // ---- 事件处理 ----

  apply(event) {
    const seq = ++this.seq;
    let outcome;
    if (!Array.isArray(event) || !event.length) {
      outcome = { status: 'error', reason: '事件应为非空数组' };
    } else {
      const handler = this['_' + event[0]];
      outcome = typeof handler === 'function'
        ? handler.call(this, event, seq)
        : { status: 'error', reason: `未知事件类型 ${String(event[0])}` };
    }
    outcome.seq = seq;
    outcome.event = Array.isArray(event) ? [...event] : event;
    this.outcomes.push(outcome);
    for (const boxId of this._boxesOf(event)) {
      if (!this.logs.has(boxId)) this.logs.set(boxId, []);
      const entry = { seq, event: outcome.event };
      if (outcome.status !== 'ok') entry.status = outcome.status;
      if (outcome.reason) entry.reason = outcome.reason;
      this.logs.get(boxId).push(entry);
    }
    for (const serial of this._locksOf(event)) {
      this.locks.get(serial)?.history.push({ seq, event: outcome.event });
    }
    this._refreshAll(seq);
    return outcome;
  }

  _boxesOf(event) {
    if (!Array.isArray(event)) return [];
    const [kind, a, b] = event;
    const ids = new Set();
    const addBox = id => { if (this.boxes.has(id)) ids.add(id); };
    const addLock = serial => {
      const lock = this.locks.get(serial);
      if (!lock) return;
      if (lock.mount) ids.add(lock.mount.box);
      if (lock.lastBox) ids.add(lock.lastBox);
      if (lock.reservedFor) ids.add(lock.reservedFor);
    };
    switch (kind) {
      case 'reserve': addLock(a); addBox(b); break;
      case 'armed': case 'latched': case 'returned': addLock(a); break;
      case 'ask': addBox(a); addLock(b); break;
      case 'mounted': case 'remove': addLock(a); addBox(b); break;
      case 'handoff': addBox(a); break;
    }
    return [...ids];
  }

  _locksOf(event) {
    if (!Array.isArray(event)) return [];
    const [kind, a, b] = event;
    switch (kind) {
      case 'reserve': case 'armed': case 'latched': case 'mounted': case 'remove': case 'returned':
        return this.locks.has(a) ? [a] : [];
      case 'ask':
        return this.locks.has(b) ? [b] : [];
      case 'handoff': {
        const box = this.boxes.get(a);
        return box ? [...box.mounts.values()] : [];
      }
    }
    return [];
  }

  _error(reason) {
    return { status: 'error', reason };
  }

  _denied(reason) {
    return { status: 'denied', reason };
  }

  _contradict(seq, boxId, kind, detail) {
    const c = { seq, box: boxId, kind, detail, sticky: true, active: true };
    this.contradictions.push(c);
    const box = this.boxes.get(boxId);
    if (box) box.sticky.push(c);
    return { status: 'contradiction', reason: detail };
  }

  // 配给：reserve（调度侧）与 ask（箱口侧请求）共用。
  _allocate(seq, serial, boxId) {
    const lock = this.locks.get(serial);
    if (!lock) return this._error(`未知锁 ${serial}`);
    const box = this.boxes.get(boxId);
    if (!box) return this._error(`未知箱口 ${boxId}`);
    switch (lock.state) {
      case 'stock':
      case 'returned':
        lock.state = 'reserved';
        lock.reservedFor = boxId;
        return { status: 'ok', note: `锁 ${serial} 已配给箱 ${boxId} 作备用` };
      case 'reserved':
        if (lock.reservedFor === boxId) return { status: 'ok', note: `锁 ${serial} 本就已配给箱 ${boxId}` };
        return this._denied(`锁 ${serial} 已配给箱 ${lock.reservedFor}，交接与归还回执未清，不能改配箱 ${boxId}`);
      case 'mounted':
        if (lock.mount.box === boxId) return { status: 'ok', note: `锁 ${serial} 已挂在箱 ${boxId}` };
        return this._denied(`锁 ${serial} 正挂在箱 ${lock.mount.box}，归还未确认，不能改配箱 ${boxId}`);
      case 'removed':
        return this._denied(`锁 ${serial} 已自箱 ${lock.lastBox} 拆下但未确认归还，回执不清时段不能改配箱 ${boxId}`);
      default:
        return this._error(`锁 ${serial} 状态异常 ${lock.state}`);
    }
  }

  _reserve(event, seq) {
    const [, serial, boxId] = event;
    return this._allocate(seq, serial, boxId);
  }

  _ask(event, seq) {
    const [, boxId, serial] = event;
    return this._allocate(seq, serial, boxId);
  }

  _armed(event) {
    const [, serial] = event;
    const lock = this.locks.get(serial);
    if (!lock) return this._error(`未知锁 ${serial}`);
    lock.armed = true;
    return { status: 'ok', note: `已向锁 ${serial} 下达布防命令（命令非实测，闭锁以 latched 为准）` };
  }

  _latched(event, seq) {
    const [, serial, session] = event;
    const lock = this.locks.get(serial);
    if (!lock) return this._error(`未知锁 ${serial}`);
    if (!Number.isInteger(session) || session < 0) {
      return this._error(`锁 ${serial} 的实测报告缺少非负整数会话号`);
    }
    const report = { session, seq };
    lock.latchedReports.push(report);
    if (lock.lastLatched && session < lock.lastLatched.session) {
      // 读取条件已变化：旧会话的迟到报告只存档，不拼入当前判断。
      return { status: 'ok', note: `锁 ${serial} 会话 ${session} 的实测迟于会话 ${lock.lastLatched.session} 到达，仅存档，不按旧会话拼接` };
    }
    lock.lastLatched = report;
    if (lock.mount) {
      const box = this.boxes.get(lock.mount.box);
      if (box && (box.session === null || session > box.session)) box.session = session;
    }
    return { status: 'ok', note: `锁 ${serial} 于会话 ${session} 实测闭锁` };
  }

  _mounted(event, seq) {
    const [, serial, boxId, slot] = event;
    const lock = this.locks.get(serial);
    if (!lock) return this._error(`未知锁 ${serial}`);
    const box = this.boxes.get(boxId);
    if (!box) return this._error(`未知箱口 ${boxId}`);
    if (!Number.isInteger(slot) || slot < 1 || slot > box.slots) {
      return this._error(`箱 ${boxId} 没有物理位 ${slot}（共 ${box.slots} 位）`);
    }
    if (lock.state === 'returned') {
      return this._contradict(seq, boxId, 'mounted-returned',
        `锁 ${serial} 已物理收回库存，却又报告挂入箱 ${boxId} 位 ${slot}，交付暂停待澄清`);
    }
    if (lock.state === 'mounted') {
      if (lock.mount.box === boxId && lock.mount.slot === slot) {
        return { status: 'ok', note: `锁 ${serial} 本已挂在箱 ${boxId} 位 ${slot}` };
      }
      return this._contradict(seq, boxId, 'mounted-twice',
        `锁 ${serial} 已挂在箱 ${lock.mount.box} 位 ${lock.mount.slot}，不能同时挂入箱 ${boxId} 位 ${slot}，交付暂停待澄清`);
    }
    if (lock.state === 'reserved' && lock.reservedFor !== boxId) {
      return this._contradict(seq, boxId, 'mounted-elsewhere',
        `锁 ${serial} 已配给箱 ${lock.reservedFor}，却报告挂入箱 ${boxId}，交付暂停待澄清`);
    }
    if (lock.state === 'removed' && lock.lastBox !== boxId) {
      return this._contradict(seq, boxId, 'mounted-elsewhere',
        `锁 ${serial} 已用于箱 ${lock.lastBox} 且归还未确认，回执不清时段不能改挂箱 ${boxId}，交付暂停待澄清`);
    }
    const occupant = box.mounts.get(slot);
    if (occupant) {
      return this._contradict(seq, boxId, 'slot-conflict',
        `箱 ${boxId} 位 ${slot} 已挂锁 ${occupant}，不能再挂锁 ${serial}，交付暂停待澄清`);
    }
    lock.state = 'mounted';
    lock.mount = { box: boxId, slot };
    lock.lastBox = boxId;
    lock.reservedFor = boxId;
    box.mounts.set(slot, serial);
    return { status: 'ok', note: `锁 ${serial} 真实挂入箱 ${boxId} 位 ${slot}` };
  }

  _remove(event, seq) {
    const [, serial, boxId] = event;
    const lock = this.locks.get(serial);
    if (!lock) return this._error(`未知锁 ${serial}`);
    const box = this.boxes.get(boxId);
    if (!box) return this._error(`未知箱口 ${boxId}`);
    if (lock.state !== 'mounted' || lock.mount.box !== boxId) {
      const where = lock.state === 'mounted' ? `挂在箱 ${lock.mount.box}` : '并未挂在任何箱口';
      return this._contradict(seq, boxId, 'remove-not-mounted',
        `报告自箱 ${boxId} 拆下锁 ${serial}，但记录中该锁${where}，交付暂停待澄清`);
    }
    box.mounts.delete(lock.mount.slot);
    lock.state = 'removed';
    lock.mount = null;
    lock.lastBox = boxId;
    return { status: 'ok', note: `锁 ${serial} 已自箱 ${boxId} 拆下；从线上消失不等于归还，未确认收回前仍留在占用清单` };
  }

  _handoff(event, seq) {
    const [, boxId, readerName] = event;
    const box = this.boxes.get(boxId);
    if (!box) return this._error(`未知箱口 ${boxId}`);
    const reader = this.readers.get(readerName);
    if (!reader) return this._error(`未知读头 ${readerName}`);
    const paused = this._pauseReasons(box);
    if (paused) return { status: 'paused', reason: `箱 ${boxId} 交付暂停：${paused}` };
    const mounted = [...box.mounts.values()].map(s => this.locks.get(s));
    if (!mounted.length) return this._denied(`箱 ${boxId} 口上无锁，不能交付`);
    if (this._unlocked(box)) {
      return this._denied(`箱 ${boxId} 当前无有效闭锁（${box.mode === 'witness' ? '见证打开窗口内' : '闭锁未实测'}），不能交付`);
    }
    const items = mounted.map(lock => ({
      serial: lock.serial,
      short: lock.short,
      format: lock.format,
      readable: reader.formats.includes(lock.format),
      armed: lock.armed,
      latched: lock.lastLatched
        ? { session: lock.lastLatched.session, fresh: this._fresh(lock, box) }
        : null,
    }));
    const clear = items.every(item => item.readable);
    const absent = [...this.locks.values()]
      .filter(lock => lock.state === 'removed' && lock.lastBox === boxId)
      .map(lock => ({ serial: lock.serial, note: `锁 ${lock.serial} 曾挂在该箱，现已从线上消失，但不能据此判定已拆下归还` }));
    const receipt = { seq, box: boxId, reader: readerName, clear, locks: items, absent };
    if (!clear) {
      receipt.advice = this.deliveryAdvice(boxId);
      receipt.note = `读头 ${readerName} 无法核验全部在箱锁，本次经过不构成可核去向`;
    }
    box.receipts.push(receipt);
    if (clear) box.lastVerified = { reader: readerName, seq };
    return { status: 'ok', note: clear ? `箱 ${boxId} 经读头 ${readerName} 交付，回执清晰` : `箱 ${boxId} 经过读头 ${readerName}，回执不清`, receipt };
  }

  _returned(event, seq) {
    const [, serial] = event;
    const lock = this.locks.get(serial);
    if (!lock) return this._error(`未知锁 ${serial}`);
    if (lock.state === 'mounted') {
      return this._contradict(seq, lock.mount.box, 'returned-while-mounted',
        `锁 ${serial} 仍挂在箱 ${lock.mount.box}，却收到归还回执，交付暂停待澄清`);
    }
    if (lock.state === 'returned') return this._error(`锁 ${serial} 重复归还回执`);
    if (lock.state === 'stock') return this._error(`锁 ${serial} 未外借，归还回执与记录不符`);
    lock.state = 'returned';
    lock.reservedFor = null;
    return { status: 'ok', note: `锁 ${serial} 已物理收回库存，退出占用清单，可再次配给` };
  }

  // ---- 派生状态 ----

  _fresh(lock, box) {
    return box.session !== null && lock.lastLatched !== null && lock.lastLatched.session === box.session;
  }

  _validLocks(box) {
    const out = [];
    for (const [slot, serial] of box.mounts) {
      const lock = this.locks.get(serial);
      if (lock.armed && this._fresh(lock, box)) out.push({ serial, slot });
    }
    return out;
  }

  _unlocked(box) {
    return this._validLocks(box).length === 0;
  }

  _pauseReasons(box) {
    const reasons = box.sticky.filter(c => c.active).map(c => c.detail);
    if (box.invariantSince !== null && box.invariantRef) reasons.push(box.invariantRef.detail);
    return reasons.length ? reasons.join('；') : null;
  }

  _refreshAll(seq) {
    for (const id of this.boxes.keys()) this._refreshBox(id, seq);
  }

  _refreshBox(id, seq) {
    const box = this.boxes.get(id);
    if (!box) return;
    const unlocked = this._unlocked(box);
    if (box.mode === 'continuous') {
      if (unlocked && box.invariantSince === null) {
        box.invariantSince = seq;
        const c = {
          seq, box: id, kind: 'continuous-unlocked', sticky: false, active: true,
          detail: `continuous 箱口 ${id} 当前没有有效闭锁，违反“始终至少保留一把有效闭锁”，相关交付暂停`,
        };
        this.contradictions.push(c);
        box.invariantRef = c;
      } else if (!unlocked && box.invariantSince !== null) {
        box.invariantRef.active = false;
        box.invariantRef.resolvedAt = seq;
        box.invariantSince = null;
        box.invariantRef = null;
      }
    } else if (unlocked && box.openSince === null) {
      box.openSince = seq;
    } else if (!unlocked && box.openSince !== null) {
      box.openWindows.push({ from: box.openSince, to: seq });
      box.openSince = null;
    }
  }

  // ---- 查询 ----

  boxLog(id) {
    return (this.logs.get(id) ?? []).map(entry => ({ ...entry, event: [...entry.event] }));
  }

  boxStatus(id) {
    const box = this.boxes.get(id);
    if (!box) throw new Error(`未知箱口 ${id}`);
    const valid = this._validLocks(box);
    return {
      mode: box.mode,
      slots: box.slots,
      session: box.session,
      locked: valid.length > 0,
      validLocks: valid.map(v => v.serial),
      paused: this._pauseReasons(box) !== null,
      pauseReasons: this._pauseReasons(box),
      locks: [...box.mounts.entries()].map(([slot, serial]) => {
        const lock = this.locks.get(serial);
        return {
          serial, slot, short: lock.short, format: lock.format, armed: lock.armed,
          latched: lock.lastLatched ? { session: lock.lastLatched.session, fresh: this._fresh(lock, box) } : null,
          valid: valid.some(v => v.serial === serial),
        };
      }),
      openWindow: box.openSince !== null ? { since: box.openSince, note: '见证打开窗口未闭合，需现场确认' } : null,
      openWindows: box.openWindows.map(w => ({ ...w })),
    };
  }

  // 实际闭锁：各箱口当前可核实的闭锁情况。
  actualLatched() {
    const out = {};
    for (const id of this.boxes.keys()) out[id] = this.boxStatus(id);
    return out;
  }

  // 可核实的箱子去向：只有清晰回执能证明去向；旧锁消失不等于归还。
  whereabouts() {
    const out = {};
    for (const [id, box] of this.boxes) {
      const last = box.receipts.length ? box.receipts[box.receipts.length - 1] : null;
      let verdict;
      if (!last) {
        verdict = '无交付回执：自装载起未经过任何读头';
      } else if (last.clear) {
        verdict = `可核：事件 ${last.seq} 经读头 ${last.reader} 核验在箱锁 ${last.locks.map(l => l.serial).join('、')}`;
      } else {
        const verified = box.lastVerified
          ? `最近可核位置为读头 ${box.lastVerified.reader}（事件 ${box.lastVerified.seq}）`
          : '至今没有清晰回执';
        verdict = `不可核：最近经过读头 ${last.reader}（事件 ${last.seq}）但未能核验全部在箱锁；${verified}`;
      }
      out[id] = {
        receipts: box.receipts.length,
        last: last ? { reader: last.reader, seq: last.seq, clear: last.clear } : null,
        lastVerified: box.lastVerified ? { ...box.lastVerified } : null,
        verdict,
      };
    }
    return out;
  }

  // 占用清单：未 returned 的外借锁始终占用；旧锁从线上消失不退出清单。
  occupancy() {
    const occupied = [];
    const inventory = [];
    for (const lock of this.locks.values()) {
      if (lock.state === 'stock' || lock.state === 'returned') {
        inventory.push({ serial: lock.serial, short: lock.short, format: lock.format, state: lock.state });
        continue;
      }
      let where;
      if (lock.state === 'mounted') where = `挂在箱 ${lock.mount.box} 位 ${lock.mount.slot}`;
      else if (lock.state === 'reserved') where = `备用位（已配给箱 ${lock.reservedFor}）`;
      else where = `已自箱 ${lock.lastBox} 拆下，未确认归还`;
      occupied.push({ serial: lock.serial, short: lock.short, format: lock.format, state: lock.state, where });
    }
    return { occupied, inventory };
  }

  // 换锁状态：只依据实体序号；短号相同的两次扫描不能证明锁已换好。
  swapStatus(id) {
    const box = this.boxes.get(id);
    if (!box) throw new Error(`未知箱口 ${id}`);
    const initial = box.initialCurrent;
    if (initial == null) return { initial: null, note: '装载时无当前锁，无换锁基线' };
    const initialLock = this.locks.get(initial);
    const mountedSerials = [...box.mounts.values()];
    const validSerials = this._validLocks(box).map(v => v.serial);
    const initialGone = !mountedSerials.includes(initial);
    const swapped = initialGone && validSerials.length > 0;
    const closedLoop = swapped && initialLock.state === 'returned';
    const notes = ['短号相同的两次扫描不能证明锁已换好，本结论依据实体序号'];
    if (!initialGone) {
      notes.push(`当前锁仍为 ${initial}`);
    } else if (!swapped) {
      notes.push(`旧锁 ${initial} 已拆下，但箱口尚无有效闭锁，换锁未完成`);
    } else {
      notes.push(`实体序号层面：旧锁 ${initial} 已拆下，${validSerials.join('、')} 已挂入并于当前会话实测闭锁`);
      const shortClash = validSerials.some(s => this.locks.get(s).short === initialLock.short);
      if (shortClash) notes.push(`新旧锁广播短号相同（${initialLock.short}），仅凭短号扫描无法区分两把锁`);
      notes.push(closedLoop
        ? `旧锁 ${initial} 已确认归还库存，交接闭环`
        : `旧锁 ${initial} 尚未确认归还（${this._stateText(initialLock)}），交接未闭环`);
    }
    return {
      initial,
      currentValid: validSerials,
      mounted: mountedSerials,
      swapped,
      closedLoop,
      note: notes.join('；'),
    };
  }

  _stateText(lock) {
    switch (lock.state) {
      case 'removed': return `已自箱 ${lock.lastBox} 拆下，未确认归还`;
      case 'reserved': return `备用位（已配给箱 ${lock.reservedFor}）`;
      case 'mounted': return `挂在箱 ${lock.mount.box} 位 ${lock.mount.slot}`;
      case 'returned': return '已归还库存';
      default: return '库存中';
    }
  }

  // 交付建议：备用锁格式只在特定读头可读时，说明当前线路可以如何交付或必须另行确认。
  deliveryAdvice(id) {
    const box = this.boxes.get(id);
    if (!box) throw new Error(`未知箱口 ${id}`);
    const mounted = [...box.mounts.values()].map(s => this.locks.get(s));
    const perReader = [...this.readers.values()].map(reader => ({
      reader: reader.name,
      clear: mounted.length > 0 && mounted.every(lock => reader.formats.includes(lock.format)),
      unreadable: mounted.filter(lock => !reader.formats.includes(lock.format)).map(lock => lock.serial),
    }));
    const usable = perReader.filter(p => p.clear).map(p => p.reader);
    let recommendation;
    if (!mounted.length) {
      recommendation = '箱口无锁，没有可交付对象';
    } else if (usable.length) {
      const blocked = perReader.filter(p => !p.clear)
        .map(p => `${p.reader} 无法核验 ${p.unreadable.join('、')}`);
      recommendation = `可经 ${usable.join('、')} 线路交付并核验全部在箱锁`
        + (blocked.length ? `；${blocked.join('；')}` : '');
    } else {
      recommendation = `没有线路能核验全部在箱锁（${mounted.map(l => `${l.serial} 格式 ${l.format}`).join('；')}），必须另行确认`;
    }
    return { locks: mounted.map(l => ({ serial: l.serial, short: l.short, format: l.format })), perReader, recommendation };
  }

  report() {
    const boxes = {};
    for (const id of this.boxes.keys()) {
      boxes[id] = {
        ...this.boxStatus(id),
        swap: this.swapStatus(id),
        whereabouts: this.whereabouts()[id],
        log: this.boxLog(id),
      };
    }
    return {
      summary: {
        boxes: [...this.boxes.keys()],
        locks: [...this.locks.keys()],
        readers: [...this.readers.keys()],
        events: this.seq,
        contradictions: this.contradictions.length,
      },
      outcomes: this.outcomes,
      boxes,
      occupancy: this.occupancy(),
      deliveryAdvice: Object.fromEntries([...this.boxes.keys()].map(id => [id, this.deliveryAdvice(id)])),
      contradictions: this.contradictions,
    };
  }
}

// 运行一份案例：装载锁、合成读头、箱口，再依次演练事件。
export function runCase(data) {
  const ex = new LockExchange();
  for (const [serial, spec] of Object.entries(data.locks ?? {})) ex.loadLock(serial, spec);
  for (const [name, formats] of Object.entries(data.readers ?? {})) ex.loadReader(name, formats);
  const slots = data.slots ?? {};
  for (const [id, spec] of Object.entries(data.boxes ?? {})) {
    ex.loadBox(id, { ...spec, slots: slots[id] ?? spec.slots ?? 1 });
  }
  for (const event of data.events ?? []) ex.apply(event);
  return ex;
}

export { LOCK_STATES };

// 演示办理引擎：根据车端、屏端各自的实配与版本、许可席位、场次事件，
// 判定某一时刻可办理的演示模式、占用中的席位、须待真实退出的项与违规激活。
//
// 约定（见 README/规程）：
// - functions 按当前实配；accepted 只说明受理，不代表已获许可。
// - observed-stop 是实退出；recall（撤销/提前结束）只是工作人员发起，未被车端采用前继续占用。
// - expires 为未撤销/未实退时最迟可继续本地服务的时间，离线并不缩短它。
// - 许可按车（scope）、功能（function）和席位（slots）发放；非 transferable 的试用项不可随备车转走。
//
// 事件台账（ledger）是唯一事实源：场次状态、席位占用、版本实配都按查询时刻 t 从台账派生，
// 因此同一条迟到回执可以追溯到原场次，而不会把历史时刻的判定“改写”掉。

export class DemoOffice {
  constructor(records = {}) {
    this.cars = new Map();
    this.screens = new Map();
    this.licenses = new Map();
    this.sessions = new Map();
    this.mounts = new Map();
    this.ledger = []; // 已受理事件，按 at 稳定排序
    this.violations = []; // read-active 观测到的非法激活
    this.program = records.program ?? {};

    if (records.car) this.registerCar(records.car);
    for (const [id, screen] of Object.entries(records.screens ?? {})) {
      this.registerScreen({ id, ...screen });
    }
    for (const license of records.licenses ?? []) this.addLicense(license);
    for (const session of records.sessions ?? []) this.openSession(session);
  }

  registerCar({ id, functions = [] }) {
    this.cars.set(id, { id, functions: [...functions] });
    return this.cars.get(id);
  }

  registerScreen({ id, functions = [] }) {
    this.screens.set(id, { id, functions: [...functions] });
    return this.screens.get(id);
  }

  addLicense(license) {
    const stored = { transferable: false, ...license };
    this.licenses.set(license.id, stored);
    return stored;
  }

  // 已领许可的场次：换屏、短时离线都不会让它提前结束。
  openSession({ id, screen, car, uses = [], expires }) {
    const first = this.licenses.get(uses[0]);
    const session = {
      id,
      screen,
      car: car ?? first?.scope,
      uses: [...uses],
      expires,
    };
    this.sessions.set(id, session);
    return session;
  }

  mount(screenId, carId) {
    if (!this.screens.has(screenId)) throw new Error('未知屏: ' + screenId);
    if (!this.cars.has(carId)) throw new Error('未知车: ' + carId);
    this.mounts.set(screenId, carId);
  }

  // 受理一条事件并按 at 插入台账。accepted 仅登记，不发放任何席位。
  ingest(event) {
    if (!event || typeof event.at !== 'number') {
      throw new Error('事件缺少数值型 at 时间戳');
    }
    this.ledger.push({ ...event });
    this.ledger.sort((a, b) => a.at - b.at);
    return this.apply(event);
  }

  // 产生即时副作用的事件：违规记录。设备实配、占用与场次状态一律走台账派生查询。
  apply(event) {
    switch (event.kind) {
      case 'read-active':
        return this.#checkReadActive(event);
      case 'accepted':
        return { accepted: true, device: event.device, want: [...(event.want ?? [])] };
      default:
        return null; // offline / recall / observed-stop / read-version / downgrade 仅入台账
    }
  }

  // 设备在 t 时刻的实配：以截至 t 最新一次 read-version 为准，否则用登记的初始实配。
  #functionsAt(device, t) {
    let latest = null;
    for (const event of this.ledger) {
      if (event.kind === 'read-version' && event.device === device.id && event.at <= t) {
        latest = event;
      }
    }
    return latest ? [...latest.functions] : [...device.functions];
  }

  // 现场观测到某屏实际激活的功能集合，逐项核验能力与席位。
  #checkReadActive(event) {
    const screen = this.screens.get(event.device);
    if (!screen) throw new Error('未知屏的实启观测: ' + event.device);
    const findings = [];
    for (const fn of event.functions ?? []) {
      const reasons = this.#denyReasons(screen.id, fn, event.at, { includeLive: true });
      if (reasons.length > 0) {
        const violation = { at: event.at, device: screen.id, function: fn, reasons };
        this.violations.push(violation);
        findings.push(violation);
      }
    }
    return { device: screen.id, at: event.at, violations: findings };
  }

  // 场次在 t 时刻的状态，完全由台账派生：
  // stopped（observed-stop）优先于 recalled/offline；expires 到期为 expired。
  sessionStateAt(sessionId, t) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('台账中没有场次: ' + sessionId);
    return this.#sessionStateAt(session, t);
  }

  #sessionStateAt(session, t) {
    const stopped = this.ledger.find(
      e => e.kind === 'observed-stop' && e.session === session.id && e.at <= t,
    );
    if (stopped) return 'stopped';
    if (session.expires <= t) return 'expired';
    if (this.ledger.some(e => e.kind === 'recall' && e.session === session.id && e.at <= t)) {
      return 'recalled';
    }
    if (this.ledger.some(e => e.kind === 'offline' && e.session === session.id && e.at <= t)) {
      return 'offline';
    }
    return 'active';
  }

  // 某时刻仍在占用许可的场次：未到 expires，且没有 observed-stop。
  // 离线与已撤销（recalled 但未实退）都仍按本地已领许可继续运行。
  #occupyingSessions(at) {
    return [...this.sessions.values()].filter(session => {
      const state = this.#sessionStateAt(session, at);
      return state !== 'stopped' && state !== 'expired';
    });
  }

  // 场次在 t 时刻仍持有的许可：降级事件从台账中即时移除对应功能许可。
  #sessionUsesAt(session, t) {
    let uses = [...session.uses];
    for (const event of this.ledger) {
      if (event.kind === 'downgrade' && event.session === session.id && event.at <= t) {
        for (const fn of event.drop ?? []) {
          const license = [...this.licenses.values()].find(
            candidate => candidate.function === fn && uses.includes(candidate.id),
          );
          if (license) uses = uses.filter(id => id !== license.id);
        }
      }
    }
    return uses;
  }

  // 某功能许可在 at 时已被场次占用的席位数。
  #sessionOccupancy(licenseId, at) {
    return this.#occupyingSessions(at)
      .filter(session => this.#sessionUsesAt(session, at).includes(licenseId))
      .length;
  }

  // 现场实启（非场次）占用：同屏截至 t 最新一次 read-active 中激活的功能。
  #liveFunctions(screenId, at) {
    let latest = null;
    for (const event of this.ledger) {
      if (event.kind === 'read-active' && event.device === screenId && event.at <= at) {
        latest = event;
      }
    }
    return latest ? [...latest.functions] : [];
  }

  // 找到支持某功能、且对指定车可用的许可。
  #licenseFor(carId, fn) {
    for (const license of this.licenses.values()) {
      if (license.function === fn && license.scope === carId) return license;
    }
    return null;
  }

  // 逐项给出在 at 时不能给某屏开通该功能的原因；空数组表示可开通。
  #denyReasons(screenId, fn, at, { includeLive = false } = {}) {
    const reasons = [];
    const screen = this.screens.get(screenId);
    if (!screen) return ['unknown-screen'];
    if (!this.#functionsAt(screen, at).includes(fn)) reasons.push('screen-missing-function');

    const car = this.#carOfScreen(screenId);
    if (!car) {
      reasons.push('screen-not-mounted');
      return reasons;
    }
    if (!this.#functionsAt(car, at).includes(fn)) reasons.push('car-missing-function');
    const license = this.#licenseFor(car.id, fn);
    if (!license) {
      reasons.push('no-license');
      return reasons;
    }
    let used = this.#sessionOccupancy(license.id, at);
    if (includeLive) {
      // 其它屏的实启也占席位，防止同一演示位重发导致两个位置同时开。
      for (const otherId of this.screens.keys()) {
        if (otherId !== screenId && this.#liveFunctions(otherId, at).includes(fn)) used += 1;
      }
    }
    if (used >= license.slots) reasons.push('no-free-slot:' + license.id);
    return reasons;
  }

  #carOfScreen(screenId) {
    const mounted = this.mounts.get(screenId);
    if (mounted) return this.cars.get(mounted);
    const viaSession = [...this.sessions.values()].find(s => s.screen === screenId);
    if (viaSession) return this.cars.get(viaSession.car);
    return this.cars.size === 1 ? [...this.cars.values()][0] : null;
  }

  // 值班员办理：某屏申请功能集合，逐项判定可否开通（accepted 不等于开通）。
  evaluateRequest(screenId, wanted, at) {
    const items = (wanted ?? []).map(fn => {
      const reasons = this.#denyReasons(screenId, fn, at);
      return { function: fn, grantable: reasons.length === 0, reasons };
    });
    return {
      at,
      screen: screenId,
      items,
      grantable: items.filter(item => item.grantable).map(item => item.function),
      denied: items.filter(item => !item.grantable),
    };
  }

  // 规程里的每个模式就是一组功能要求；按当前实配、许可未到期范围与离线继续规则判定。
  // 模式的全部要求都可开通才算可办（部分能力缺失时，只含子集的基础模式仍可办）。
  availableModes(screenId, at) {
    return Object.entries(this.program).map(([mode, required]) => {
      const items = required.map(fn => {
        const reasons = this.#denyReasons(screenId, fn, at);
        return { function: fn, grantable: reasons.length === 0, reasons };
      });
      return { mode, required: [...required], runnable: items.every(item => item.grantable), items };
    });
  }

  // 工作人员降级：场次放弃部分功能，立即释放对应许可席位（不影响其余功能）。
  // 仅登记台账，实际使用集在查询时派生，重放可完整重建。
  downgrade(sessionId, drop, at) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('台账中没有场次: ' + sessionId);
    const dropped = [];
    for (const fn of drop ?? []) {
      const license = [...this.licenses.values()].find(
        candidate => candidate.function === fn && session.uses.includes(candidate.id),
      );
      if (license) dropped.push(fn);
    }
    this.ingest({ kind: 'downgrade', device: 'staff', session: sessionId, drop: dropped, at });
    return { session: sessionId, dropped, remaining: this.#sessionUsesAt(session, at) };
  }

  // 工作人员申请提前结束：等同发起撤销，须等 observed-stop 才真正释放。
  requestEarlyEnd(sessionId, at) {
    return this.ingest({ kind: 'recall', device: 'staff', session: sessionId, at });
  }

  // 换备台：把屏装到另一台车；不可转的试用项不能借走，返回被拦下的功能。
  switchCar(screenId, toCarId, at) {
    const target = this.cars.get(toCarId);
    if (!target) throw new Error('未知备车: ' + toCarId);
    this.mount(screenId, toCarId);
    const blocked = [];
    for (const license of this.licenses.values()) {
      const inUse = this.#liveFunctions(screenId, at).includes(license.function) ||
        [...this.sessions.values()].some(
          session => session.screen === screenId &&
            this.#sessionUsesAt(session, at).includes(license.id),
        );
      if (license.transferable !== true && inUse && license.scope !== toCarId) {
        blocked.push({ function: license.function, license: license.id, reason: 'not-transferable' });
      }
    }
    return { screen: screenId, car: toCarId, blocked };
  }

  // 一场演示在 at 时刻的全景：可办模式、占用席位、须待真实退出的项、违规激活。
  sceneReport(screenId, at) {
    const car = this.#carOfScreen(screenId);
    const occupying = this.#occupyingSessions(at).map(session => {
      const state = this.#sessionStateAt(session, at);
      return {
        session: session.id,
        screen: session.screen,
        state,
        uses: this.#sessionUsesAt(session, at),
        expires: session.expires,
        awaitingRealStop: state === 'recalled' || state === 'offline',
      };
    });
    const waitingForStop = [...new Set(
      occupying
        .filter(entry => entry.awaitingRealStop)
        .flatMap(entry => entry.uses.map(id => this.licenses.get(id)?.function).filter(Boolean)),
    )];
    return {
      at,
      screen: screenId,
      car: car?.id ?? null,
      screenFunctions: this.screens.get(screenId) ? this.#functionsAt(this.screens.get(screenId), at) : [],
      carFunctions: car ? this.#functionsAt(car, at) : [],
      modes: this.availableModes(screenId, at),
      request: this.evaluateRequest(screenId, this.program.full ?? [], at),
      occupancy: occupying,
      waitingForRealStop: waitingForStop,
      liveFunctions: this.#liveFunctions(screenId, at),
      violations: this.violations.filter(v => v.at <= at && v.device === screenId),
    };
  }

  // 从初始 records 与一组事件重放出一个新引擎（不污染当前实例）。
  replay(records, events) {
    const copy = new DemoOffice(records);
    for (const event of [...events].sort((a, b) => a.at - b.at)) copy.ingest(event);
    return copy;
  }
}

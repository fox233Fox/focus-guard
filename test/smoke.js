#!/usr/bin/env node
// 集成冒烟测试 —— 用 electron stub 跑真实主进程接线，不依赖 Electron GUI
//
// 覆盖：
//   ① 启动即监督（拆掉 v1 的 session 总闸）
//   ② HTTP /ping /report /command /ack 四个端点
//   ③ 指令队列：/report 响应体顺路带回 cmd（修 F2 的通道）
//   ④ IPC：开始块 / 兑换休息 / 收工摩擦 / 改配置降级摩擦
//   ⑤ 落盘：days[] 写入 store
//
// 运行：node test/smoke.js

const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

// 绝不让测试碰真实注册表（写 HKCU Run 项是不可逆的机器状态变更）
process.env.FG_DISABLE_AUTOSTART = '1';
process.env.FG_NO_BOOT_BLOCK = '1';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// ---------- electron stub ----------
const ipcHandlers = new Map();
const createdWindows = [];
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-smoke-'));

class FakeWin {
  constructor(opts = {}) {
    this.opts = opts;
    this._destroyed = false;
    this._visible = false;
    this._bounds = { x: 0, y: 0, width: opts.width || 800, height: opts.height || 600 };
    this._listeners = {};
    this._wcListeners = {};
    this.webContents = {
      send: (ch, p) => { this._sent = this._sent || []; this._sent.push({ ch, p }); },
      on: (ev, cb) => { (this._wcListeners[ev] = this._wcListeners[ev] || []).push(cb); },
      once: (ev, cb) => { (this._wcListeners[ev] = this._wcListeners[ev] || []).push(cb); },
      emit: (ev, ...a) => { for (const cb of (this._wcListeners[ev] || [])) cb(...a); },
    };
    createdWindows.push(this);
  }
  loadFile() { return this; }
  on(ev, cb) { (this._listeners[ev] = this._listeners[ev] || []).push(cb); return this; }
  once(ev, cb) { return this.on(ev, cb); }
  emit(ev, ...a) { for (const cb of (this._listeners[ev] || [])) cb(...a); }
  isDestroyed() { return this._destroyed; }
  isVisible() { return this._visible; }
  isFocused() { return false; }
  show() { this._visible = true; }
  showInactive() { this._visible = true; }
  hide() { this._visible = false; }
  focus() {}
  center() {}
  flashFrame() {}
  setPosition() {}
  setAlwaysOnTop() {}
  moveTop() {}
  isMinimized() { return false; }
  restore() { this._visible = true; }
  getBounds() { return this._bounds; }
  close() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._visible = false;
    // 真实 Electron 的 'closed' 不是同步派发的。这里故意延后一拍，
    // 好让「close 之后立刻又开一个同名窗口」这类竞态在测试里暴露出来。
    setTimeout(() => this.emit('closed'), 0);
  }
}

const electronStub = {
  __quitCalls: 0,
  __exitCalls: 0,
  app: {
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => { electronStub.__quitCalls++; },
    exit: () => { electronStub.__exitCalls++; },
    requestSingleInstanceLock: () => true,
    getPath: () => tmpUserData,
    isPackaged: false,
  },
  Tray: class {
    constructor() { this._menu = null; }
    setToolTip() {}
    setContextMenu(m) { this._menu = m; }
  },
  Menu: { buildFromTemplate: (t) => ({ items: t }) },
  nativeImage: { createFromBuffer: () => ({}) },
  BrowserWindow: FakeWin,
  ipcMain: {
    on: (ch, cb) => { ipcHandlers.set(ch, cb); },
  },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
  },
  powerMonitor: { on: () => {} },
  shell: {},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, parent, isMain);
};

// ---------- 引入主进程 ----------
const mainPath = path.join(__dirname, '..', 'src', 'main.js');
const FG = require(mainPath);
const D = FG._debug;

function send(ch, ...args) {
  const h = ipcHandlers.get(ch);
  if (!h) throw new Error(`IPC 未注册：${ch}`);
  h({}, ...args);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = () => `http://127.0.0.1:${D.getPort()}`;

(async () => {
  // 等 whenReady + startServer 生效
  for (let i = 0; i < 50 && !D.getDay(); i++) await sleep(50);

  // 立刻关掉真实轮询：它会用 Date.now() 每 400ms 打一次 tick，
  // 和下面注入的合成时间戳交错，会污染「走神 streak」（表现为偶发失败）。
  D.setPolling(false);
  await sleep(150);

  console.log('\n[启动]');
  const day = D.getDay();
  ok('day 已创建', !!day);
  ok('① 启动即监督（无 session 总闸）', day.supervising === true);
  ok('主窗口已创建', createdWindows.length > 0, `窗口数=${createdWindows.length}`);
  ok('端口已监听', D.getPort() > 0, `port=${D.getPort()}`);

  console.log('\n[HTTP 端点]');
  let r = await fetch(`${BASE()}/ping`);
  let j = await r.json();
  ok('/ping 返回 focus-guard v2', j.name === 'focus-guard' && j.v === 2, JSON.stringify(j));
  ok('/ping 带 supervising=true', j.supervising === true);
  ok('/ping 带 onBreak=false', j.onBreak === false);

  r = await fetch(`${BASE()}/command`);
  j = await r.json();
  ok('/command 空队列返回 null', j.ok === true && j.cmd === null, JSON.stringify(j));

  r = await fetch(`${BASE()}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.bilibili.com/video/BV1', tabId: 42, windowId: 1, ts: Date.now() }),
  });
  j = await r.json();
  ok('/report 接收上报', j.ok === true);
  ok('/report 记下 tabId', D.getLastTab() && D.getLastTab().tabId === 42);
  ok('/report 响应体带 cmd 字段', Object.prototype.hasOwnProperty.call(j, 'cmd'));

  r = await fetch(`${BASE()}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'null',
  });
  j = await r.json();
  ok('/report 拒绝非对象 body 且不抛异常', r.status === 400 && j.ok === false, JSON.stringify(j));
  ok('/report 非对象 body 不覆盖上次标签页', D.getLastTab() && D.getLastTab().tabId === 42);

  r = await fetch(`${BASE()}/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 999, ok: true }),
  });
  ok('/ack 接收确认', (await r.json()).ok === true);

  console.log('\n[指令通道：修 F2]');
  D.queueCmd({ type: 'activateTab', tabId: 77 });
  r = await fetch(`${BASE()}/command`);
  j = await r.json();
  ok('② /command 取到排队指令', j.cmd && j.cmd.type === 'activateTab' && j.cmd.tabId === 77, JSON.stringify(j));
  ok('指令带自增 id', j.cmd && typeof j.cmd.id === 'number');

  r = await fetch(`${BASE()}/command`);
  j = await r.json();
  ok('指令取出后队列清空', j.cmd === null);

  // 顺路带回：/report 的响应体也能拿到指令
  D.queueCmd({ type: 'activateTab', tabId: 88 });
  r = await fetch(`${BASE()}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.zhihu.com/x', tabId: 88, windowId: 1, ts: Date.now() }),
  });
  j = await r.json();
  ok('② /report 响应体顺路带回指令', j.cmd && j.cmd.tabId === 88, JSON.stringify(j));

  // 指令过期自动丢弃（防止扩展离线时执行陈旧指令）
  D.queueCmd({ type: 'activateTab', tabId: 55 });
  await sleep(6500);
  r = await fetch(`${BASE()}/command`);
  j = await r.json();
  ok('过期指令自动丢弃', j.cmd === null, JSON.stringify(j));

  // 扩展不回 ack 时，tryActivateTab 应该超时返回 false 而不是挂住
  const t0 = Date.now();
  const actOk = await D.tryActivateTab(123, 600);
  const waited = Date.now() - t0;
  ok('无 ack 时超时返回 false', actOk === false);
  ok('超时不挂住（<2s）', waited < 2000, `waited=${waited}ms`);

  console.log('\n[修复验证：摩擦卡不再丢消息]');
  {
    // 用户实测「弹出来了但没让我填理由」→ 首次 send 发生在页面加载完之前，消息丢了。
    // 现在 pushWhenReady 会缓存，did-finish-load 时补投。
    const t0 = Date.now();
    await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, t0);
    const acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, t0 + 1000);
    const urge = acts.find((a) => a.type === 'urge');
    ok('③ 走神触发进入摩擦卡', !!urge, JSON.stringify(acts.map(a => a.type)));
    ok('③ 无块走神时 urge 带 needIntent', urge && urge.needIntent === true);

    const uw = D.getWindows().urge;
    ok('③ 摩擦卡窗口已创建', !!uw && !uw.isDestroyed());
    ok('③ 页面未就绪时不发送（缓存起来）', uw && uw._lastPush && uw._lastPush.channel === 'urge-data');
    ok('③ 页面未就绪时 send 次数为 0', !uw._sent || uw._sent.length === 0);

    // 模拟页面加载完成
    uw.webContents.emit('did-finish-load');
    ok('③ 页面就绪后补投成功', uw._sent && uw._sent.length === 1 && uw._sent[0].ch === 'urge-data');
    ok('③ 补投的载荷是 needIntent 模式', uw._sent[0].p.needIntent === true);
    ok('③ 摩擦卡带上了可用额度', typeof uw._sent[0].p.creditsMs === 'number');
  }

  console.log('\n[修复验证：卡片不会自己消失]');
  {
    const uw = D.getWindows().urge;
    // 先确保卡片确实在屏幕上（页面就绪后 syncUrgeCard 才会真正 show）
    await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, Date.now());
    ok('③ 摩擦卡当前可见', uw && uw.isVisible() === true);
    uw.hide();   // 模拟用户按回车 / 手动关掉
    ok('③ 模拟用户把卡片关掉', uw.isVisible() === false);
    // 仍然停在摸鱼页 → 下一次判定必须把卡重新推上来
    await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, Date.now());
    ok('③ 只要还在摸鱼页，卡片会自己回来', uw.isVisible() === true);
    // 换到另一个分心站也不该消失
    await D.feedJudgment({ state: 'distract', site: 'zhihu.com', away: false }, Date.now());
    ok('③ 换分心站卡片仍在', uw.isVisible() === true);
    // 真正回到专注才允许消失
    await D.feedJudgment({ state: 'focus', site: '', away: false }, Date.now());
    ok('③ 回到专注后卡片才消失', uw.isVisible() === false);
  }

  console.log('\n[修复验证：无块状态也会强制]');
  {
    const t0 = Date.now() + 10000;
    const kinds = [];
    for (let i = 1; i <= 70; i++) {
      const acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, t0 + i * 1000);
      for (const a of acts) kinds.push(a.type + (a.stage ? a.stage : ''));
    }
    ok('③ 无块状态持续提醒', kinds.filter(k => k === 'remind').length >= 3, kinds.join(','));
    ok('③ 无块状态会触发阻止', kinds.some(k => k === 'block1'), kinds.join(','));
  }

  console.log('\n[IPC：块]');
  D.setLastTab({ url: 'https://docs.example.com/x', tabId: 7, windowId: 1 });
  send('urge-start-block', { intent: '写阶段 2 代码' });
  ok('④ 开始块成功', !!day.current, JSON.stringify(day.getStatus(Date.now())));
  ok('块带任务声明', day.current && day.current.intent === '写阶段 2 代码');
  // V4-1：任务要记住，下次开机自动开块时复用
  ok('⑤ 记住了上次任务（供开机自动开块复用）', D.getCfg().lastIntent === '写阶段 2 代码',
     `lastIntent="${D.getCfg().lastIntent}"`);

  console.log('\n[修复验证：放行此站（V4-4）]');
  {
    D.setLastTab({ url: 'https://docs.example.com/api', tabId: 7, windowId: 1 });
    send('urge-whitelist', { note: '查接口文档' });
    ok('⑤ 「这是工作，放行此站」加入本块临时放行',
       day.current && day.current.tempSites.includes('docs.example.com'),
       JSON.stringify(day.current && day.current.tempSites));
    ok('⑤ 判定用的配置带上了临时放行',
       D.getEffCfg().targetSites.includes('docs.example.com'),
       JSON.stringify(D.getEffCfg().targetSites));
    ok('⑤ 永久白名单没有被污染', !D.getCfg().targetSites.includes('docs.example.com'),
       JSON.stringify(D.getCfg().targetSites));
    ok('⑤ 放行理由进了块小结',
       day.current.tempAllowLog.some((x) => x.note === '查接口文档'));
  }

  day.current.focusMs = 45 * 60000;   // 直接给足专注时长，跳过等待
  ok('⑤ 45分钟块有≈10分钟额度', Math.abs(day.getStatus(Date.now()).creditLeftMs - 10 * 60000) < 60000,
     `credit=${day.getStatus(Date.now()).creditLeftMs}`);

  console.log('\n[修复验证：频繁切换页面（V4-7）]');
  {
    const t0 = Date.now() + 50000;
    const acts = [];
    for (let i = 0; i < 12; i++) {
      acts.push(...await D.feedJudgment(
        { state: 'focus', url: `https://docs.example.com/p${i}`, site: 'docs.example.com', away: false },
        t0 + i * 5000));
    }
    ok('⑤ 快速切页面会产出 thrash 动作',
       acts.some((a) => a.type === 'thrash'), acts.map((a) => a.type).join(','));
    ok('⑤ 抖动记进当前块', day.current.thrashCount >= 1, String(day.current.thrashCount));
    const rm = D.getWindows().reminder;
    const text = rm && rm._lastPush && rm._lastPush.payload ? rm._lastPush.payload.text : '';
    ok('⑤ 弹出了提醒（含切换次数）', /切了 \d+ 次/.test(text), text);
  }

  console.log('\n[IPC：休息额度（V3）]');
  send('main-break');
  const st = day.getStatus(Date.now());
  ok('⑤ 进入休息成功', st.onBreak === true, JSON.stringify(st));
  ok('⑤ 休息中仍有额度', st.creditLeftMs > 0, `credit=${st.creditLeftMs}`);
  send('main-break-end');
  ok('⑤ 提前结束休息', day.getStatus(Date.now()).onBreak === false);

  send('main-settle');
  ok('⑤ 结束块后 current 清空', day.current === null);
  ok('⑤ 块已进 blocks 列表', day.blocks.length === 1, `blocks=${day.blocks.length}`);
  ok('⑤ 块结束后额度归零（V3-1 不继承）', day.getStatus(Date.now()).creditLeftMs === 0,
     `credit=${day.getStatus(Date.now()).creditLeftMs}`);

  console.log('\n[V5-1：结束块 = 开始休息（用户实测场景）]');
  {
    // 用户实测：专注 45+ 分钟 → 点「结束这一块」→ 打开网页想休息 →
    // 旧实现立刻被无块状态按住（8 秒内强制切走），而他看到的小结还写着「额度 14 分」。
    const st1 = day.getStatus(Date.now());
    ok('⑤ 结算后自动进入休息窗口（不再裸奔到无块状态）',
       st1.onBreak === true && st1.restKind === 'window', JSON.stringify(st1));
    ok('⑤ 休息时长 = 这一块挣到、还没花掉的额度',
       Math.abs(st1.restTotalMs - day.blocks[0].creditLeftMs) < 1000,
       `restTotalMs=${st1.restTotalMs} blockCreditLeft=${day.blocks[0].creditLeftMs}`);
    ok('⑤ 休息时长在 9~12 分钟量级', st1.restTotalMs >= 9 * 60000 && st1.restTotalMs <= 12 * 60000,
       `restTotalMs=${st1.restTotalMs}`);

    // 窗口内打开分心网页：一条动作都不许有（不提醒、不阻止）
    const t1 = Date.now() + 5000;
    let acts = [];
    for (let i = 1; i <= 6; i++) {
      acts.push(...await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, t1 + i * 1000));
    }
    ok('⑤ 休息窗口内刷分心网页完全没有动作（不提醒/不阻止）',
       acts.length === 0, acts.map((a) => a.type).join(','));
    const uw1 = D.getWindows().urge;
    ok('⑤ 休息窗口内不弹摩擦卡', !uw1 || uw1.isVisible() !== true);

    // 休息窗口里「开始一个块」的声明卡：自己点出来的，允许取消
    send('main-start-block');
    const uw2 = D.getWindows().urge;
    uw2.webContents.emit('did-finish-load');
    ok('⑤ 休息中能弹出声明卡', !!uw2 && uw2.isVisible() === true);
    ok('⑤ 声明卡标了 declare（可取消）',
       uw2._lastPush && uw2._lastPush.payload && uw2._lastPush.payload.declare === true,
       JSON.stringify(uw2._lastPush && uw2._lastPush.payload));
    D.showReminder({ distractMs: 5000, site: 'bilibili.com', level: 1 });
    ok('⑤ 声明卡收到压力数据仍保留 declare',
       uw2._lastPush && uw2._lastPush.payload && uw2._lastPush.payload.declare === true,
       JSON.stringify(uw2._lastPush && uw2._lastPush.payload));
    send('urge-cancel');
    ok('⑤ 声明卡可以取消', uw2.isVisible() === false);

    // 把窗口拨到即将到点，验证「到点才提醒」
    day.restUntil = Date.now() + 1000;
    const restEndAt = day.restUntil;   // 下面这一拍会把 restUntil 清 0，先存下来
    acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, restEndAt + 500);
    ok('⑤ 休息窗口到点发 restOver', acts.some((a) => a.type === 'restOver'),
       acts.map((a) => a.type).join(','));
    ok('⑤ 到点这一拍仍然不提醒', !acts.some((a) => a.type === 'urge' || a.type === 'remind'),
       acts.map((a) => a.type).join(','));

    const tAfter = restEndAt + 2000;
    acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, tAfter);
    acts.push(...await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, tAfter + 1000));
    ok('⑤ 休息结束后才出现提醒', acts.some((a) => a.type === 'urge'),
       acts.map((a) => a.type).join(','));
    send('urge-cancel');
    ok('⑤ 走神卡不能一键取消（V3-11 不变）', D.getWindows().urge.isVisible() === true);

    // 回归宽限：到点后 60 秒内只提醒、不强制收走（人刚点开网页不该被立刻切走）
    acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, tAfter + 20000);
    ok('⑤ 休息结束后的宽限内不强制收走页面', !acts.some((a) => a.type === 'block'),
       acts.map((a) => a.type).join(','));
    acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, tAfter + 90000);
    ok('⑤ 宽限过后恢复强制', acts.some((a) => a.type === 'block'),
       acts.map((a) => a.type).join(','));
  }

  console.log('\n[IPC：不到最小时长不能结束（V3-4）]');
  send('urge-start-block', { intent: '短块测试' });
  ok('⑤ 新块不继承上一块的临时放行', day.current.tempSites.length === 0,
     JSON.stringify(day.current.tempSites));
  day.current.focusMs = 3 * 60000;
  const beforeBlocks = day.blocks.length;
  send('main-settle');
  ok('⑤ 不到最小时长被拒绝', day.current !== null && day.blocks.length === beforeBlocks);
  ok('⑤ 拒绝后打开摩擦窗', !!D.getFriction() && D.getFriction().kind === 'settle',
     JSON.stringify(D.getFriction() && D.getFriction().kind));
  send('confirm-cancel');
  ok('⑤ 取消后块仍在', day.current !== null);
  // 强制结算（模拟走完摩擦）
  FG.settleCurrent('discarded', true);
  ok('⑤ 走完摩擦后可以作废', day.current === null);
  ok('⑤ 作废块 minOk=false', day.blocks[day.blocks.length - 1].minOk === false);

  console.log('\n[IPC：收工摩擦]');
  send('main-dayend');
  const f = D.getFriction();
  // V5-2：今天已经结算过一个 45 分钟有效块 → 收工走「已达标」轻档：
  // 免冷却、免抄写，只留一句为什么收工。
  ok('⑤ 达标后收工走轻档（dayEndOk）', !!f && f.kind === 'dayEndOk', JSON.stringify(f));
  ok('⑤ 达标后收工免冷却', f && f.cooldownMs === 0, `cooldown=${f && f.cooldownMs}`);
  ok('⑤ 达标后收工免抄写', f && f.phraseKey === '', `phraseKey=${f && f.phraseKey}`);
  ok('收工摩擦要求填理由', f && f.askReason === true);
  ok('摩擦中监督仍在（未提前结束）', day.supervising === true);
  send('confirm-cancel');
  ok('取消摩擦后仍监督', day.supervising === true && D.getFriction() === null);

  console.log('\n[IPC：改配置降级]');
  const cfg = JSON.parse(JSON.stringify(D.getCfg()));
  const origReminds = cfg.blockAfterReminds;
  cfg.blockAfterReminds = origReminds + 40;   // 调高 = 放松 → 应触发降级确认
  send('settings-save', cfg);
  const f2 = D.getFriction();
  ok('⑤ 放松配置触发降级确认', !!f2 && f2.kind === 'config', JSON.stringify(f2 && f2.kind));
  ok('降级确认列出变化项', f2 && f2.changes.length > 0, JSON.stringify(f2 && f2.changes));
  ok('变化项标记为放松', f2 && f2.changes.some((c) => c.weakening));
  ok('降级未生效（仍用旧值）', D.getCfg().blockAfterReminds === origReminds,
     `now=${D.getCfg().blockAfterReminds} orig=${origReminds}`);
  send('confirm-cancel');

  const cfg2 = JSON.parse(JSON.stringify(D.getCfg()));
  cfg2.remindText = '换个文案';   // 无害改动 → 应直接生效
  send('settings-save', cfg2);
  ok('无害改动直接生效', D.getCfg().remindText === '换个文案');
  ok('无害改动不触发摩擦', D.getFriction() === null);

  console.log('\n[落盘]');
  D.saveDay();
  const dataFile = path.join(tmpUserData, 'data', 'focus-guard.json');
  ok('数据文件已生成', fs.existsSync(dataFile), dataFile);
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  ok('schema_version = 2', saved.schema_version === 2);
  ok('days 已写入', Array.isArray(saved.days) && saved.days.length === 1, `days=${(saved.days || []).length}`);
  ok('day 记录含 blocks', saved.days[0].blocks && saved.days[0].blocks.length === 2,
     `blocks=${(saved.days[0].blocks || []).length}`);
  ok('block 记录含 intent', saved.days[0].blocks[0].intent === '写阶段 2 代码');

  console.log('\n[修复验证：退出（V4-8）]');
  {
    send('main-quit');
    const f1 = D.getFriction();
    // V5-2：已达标 → 退出也不再 3 分钟 + 抄写
    ok('⑤ 点退出会打开确认窗（已达标轻档）', !!f1 && f1.kind === 'quitOk', JSON.stringify(f1 && f1.kind));
    ok('⑤ 达标后退出免冷却免抄写', !!f1 && f1.cooldownMs === 0 && f1.phraseKey === '',
       JSON.stringify({ cd: f1 && f1.cooldownMs, phraseKey: f1 && f1.phraseKey }));

    const cw = D.getWindows().confirm;
    ok('⑤ 确认窗已创建', !!cw && !cw.isDestroyed());
    cw.webContents.emit('did-finish-load');
    send('confirm-ready');
    const sent = (cw._sent || []).filter((x) => x.ch === 'confirm-data');
    ok('⑤ 确认窗拿到了 quit 载荷',
       sent.length > 0 && /确认退出/.test(sent[sent.length - 1].p.title),
       JSON.stringify(sent.map((x) => x.p && x.p.title)));

    // 竞态复现：取消后立刻再点退出，必须能重新打开窗口
    send('confirm-cancel');
    ok('⑤ 取消后引用立即清空（不等 closed 事件）', D.getWindows().confirm === null);
    send('main-quit');
    const cw2 = D.getWindows().confirm;
    ok('⑤ 取消后立刻再点退出能重新开窗',
       !!cw2 && !cw2.isDestroyed() && D.getFriction().kind === 'quitOk');

    const before = electronStub.__quitCalls;
    send('confirm-ok', {});
    ok('⑤ 抄写通过后调用 app.quit', electronStub.__quitCalls === before + 1,
       `calls=${electronStub.__quitCalls}`);
    ok('⑤ 退出后摩擦状态已清理', D.getFriction() === null);
  }

  console.log('\n[V6 跨天 / 远程 / 键鼠活动开块]');
  {
    // 跨天：喂一个「两天后」的时间戳，旧日应保存、新日应开始
    const future = Date.now() + 2 * 86400000;
    const oldStarted = D.getDay().startedAt;
    const rolled = D.rolloverDayIfNeeded(future);
    ok('跨天触发', rolled === true);
    const nd = D.getDay();
    ok('新日已开始（supervising）', nd && nd.supervising === true);
    ok('新日 startedAt 是日切点', nd.startedAt === D.dayBoundaryAt(future));
    ok('旧日与新日不同', nd.startedAt !== oldStarted);
    const saved2 = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    ok('旧日已落盘（结束理由=跨天自动收工）',
       saved2.days.some((d) => d.end_reason === '跨天自动收工'),
       JSON.stringify(saved2.days.map((d) => d.end_reason)));

    // 远程：进入 → 暂停；退出 → 保持暂停、记 remote 段
    const t1 = Date.now();
    D.setRemote(true, t1);
    ok('远程中：remoteActive', D.getRemote().active === true);
    ok('远程中：监督暂停', D.getDay().supervising === false);
    ok('远程中：记了 remoteStartAt', D.getDay().remoteStartAt === t1);
    D.setRemote(false, t1 + 5000);
    ok('远程结束：remoteActive 清掉', D.getRemote().active === false);
    ok('远程结束：保持暂停（不自动恢复）', D.getDay().supervising === false);
    ok('远程结束：remote 段计入 day', D.getDay().remoteMs === 5000,
       `remoteMs=${D.getDay().remoteMs}`);

    // 键鼠活动触发开块：等待起点之后有输入才开
    const t2 = Date.now();
    D.getDay().resume(t2);
    D.getCfg().lastIntent = 'smoke-auto';
    D.setPendingAutoBlock(true, t2);
    D.maybeAutoBlock({ idleMs: 60000 }, t2 + 1000);   // 输入在等待起点之前
    ok('等待起点之前的输入不开块', !D.getDay().current);
    D.maybeAutoBlock({ idleMs: 500 }, t2 + 2000);      // 之后有输入
    ok('键鼠活动后自动开块', !!D.getDay().current && D.getDay().current.intent === 'smoke-auto');
    ok('自动开块后清掉等待标记', D.getPendingAutoBlock().pending === false);
    D.saveDay();
    const saved3 = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    ok('新日作为独立记录落盘', saved3.days.length === 2, `days=${saved3.days.length}`);

    // 收工后重新开始监督：复用同一日对象和同一条存储记录
    const dayBeforeResume = D.getDay();
    dayBeforeResume.end(Date.now(), '测试收工');
    D.saveDay();
    send('main-resume');
    ok('重新开始监督复用同一日对象',
       D.getDay() === dayBeforeResume && D.getDay().supervising === true);
    ok('重新开始监督清掉 endedAt', D.getDay().endedAt === 0);
    D.saveDay();
    const saved4 = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    ok('重新开始监督不新增日记录', saved4.days.length === 2, `days=${saved4.days.length}`);

    // 临时白名单缓存：跨天必须失效
    D.setLastTab({ url: 'https://docs.example.com/x', tabId: 9, windowId: 1 });
    send('urge-start-block', { intent: '缓存测试' });
    send('urge-whitelist', { note: '缓存' });
    ok('临时白名单进入判定配置', D.getEffCfg().targetSites.includes('docs.example.com'));
    D.rolloverDayIfNeeded(Date.now() + 3 * 86400000);
    ok('跨天后临时白名单缓存失效',
       !D.getEffCfg().targetSites.includes('docs.example.com'),
       JSON.stringify(D.getEffCfg().targetSites));
  }

  console.log('\n[V8 暂停监督 / 永久白名单管理]');
  {
    // 暂停监督：不判定、不提醒、不计时；恢复后块接着计时
    send('urge-start-block', { intent: '暂停测试' });
    const b = D.getDay().current;
    ok('暂停测试块已开始', !!b);
    await D.feedJudgment({ state: 'focus', away: false }, Date.now() + 1000);
    const beforeFocus = b ? b.focusMs : 0;
    ok('暂停前块有专注时长', beforeFocus > 0, `focus=${beforeFocus}`);
    send('main-pause');
    ok('暂停后 supervising=false', D.getDay().supervising === false);
    ok('暂停后 paused=true', D.getDay().paused === true);
    const acts = await D.feedJudgment({ state: 'distract', site: 'bilibili.com', away: false }, Date.now() + 5000);
    ok('暂停期间走神不产生任何动作', acts.length === 0, acts.map((a) => a.type).join(','));
    ok('暂停期间不计专注', b && b.focusMs === beforeFocus, `focus=${b && b.focusMs}`);
    send('main-resume');
    ok('恢复后 supervising=true 且 paused=false', D.getDay().supervising === true && D.getDay().paused === false);
    ok('恢复后块仍在（未被结算）', D.getDay().current === b);

    // 永久白名单：新增走摩擦，确认后生效；移除直接生效
    const beforeSites = D.getWhitelist();
    send('wl-save', { sites: beforeSites.concat(['github.com', 'https://Example.edu.cn/x']) });
    const f = D.getFriction();
    ok('新增永久白名单触发降级确认', !!f && f.kind === 'config', JSON.stringify(f && f.kind));
    ok('确认前白名单未变', !D.getWhitelist().includes('github.com'), JSON.stringify(D.getWhitelist()));
    ok('变化项列出新增站点', f && f.changes.some((c) => c.key === 'targetSites' && c.weakening),
       JSON.stringify(f && f.changes));
    send('confirm-ok', {});
    ok('确认后永久白名单生效',
       D.getWhitelist().includes('github.com') && D.getWhitelist().includes('example.edu.cn'),
       JSON.stringify(D.getWhitelist()));
    ok('永久白名单进入判定配置', D.getEffCfg().targetSites.includes('github.com'));

    send('wl-save', { sites: ['example.edu.cn'] });
    ok('移除白名单直接生效（收紧）',
       D.getWhitelist().length === 1 && D.getWhitelist()[0] === 'example.edu.cn',
       JSON.stringify(D.getWhitelist()));
    ok('移除白名单不触发摩擦', D.getFriction() === null);

    // 白名单管理窗：打开 → 握手 → 推送数据 / 取当前标签页域名
    send('wl-open');
    const ww = D.getWindows().whitelist;
    ok('白名单管理窗已创建', !!ww && !ww.isDestroyed());
    send('wl-data-req');
    ok('白名单窗收到数据推送', ww && (ww._sent || []).some((x) => x.ch === 'wl-data'));
    D.setLastTab({ url: 'https://docs.example.com/x', tabId: 11, windowId: 1 });
    send('wl-current');
    ok('白名单窗能取到当前标签页域名',
       ww && (ww._sent || []).some((x) => x.ch === 'wl-domain' && x.p && x.p.domain === 'docs.example.com'));
  }

  console.log(`\n${'='.repeat(46)}`);
  console.log(`冒烟测试：${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(46));
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('冒烟测试异常：', e);
  process.exit(1);
});

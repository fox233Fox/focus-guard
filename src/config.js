// 配置模块 —— 把所有可调参数抽到 config.json，用户可自由调整
// 首次运行生成默认 config.json；之后读取用户改过的值。
// v2 新增参数见 docs/decisions-focus-guard-v2.md（V2-7 ~ V2-22）

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  // V4-6：配置版本号。loadConfig 会按它跑迁移。
  // 为什么需要：Object.assign(DEFAULTS, user) 意味着**已保存的旧值永远覆盖新默认值**，
  // 所以改默认值对老用户完全无效（用户实测「走神 30 秒才退出」就是这么来的：
  // 老配置里还留着 v1 的 blockAfterMs=90000 / blockAfterReminds=10）。
  configVersion: 9,

  // 主程序本地端口（扩展上报 URL 用）；被占用时程序会自动往后试几个
  port: 17651,

  // ---- 提醒（v1 D10）----
  remindIntervalMs: 4000,      // 提醒重复间隔（毫秒），越小越频繁
  remindMaxLevel: 4,           // 提醒视觉/声音分级上限
  remindText: '你走神了，请及时回到', // 提醒卡主文案（可自定义）

  // ---- 阻止触发（v1 D11）----
  // V3-10：用户要求「十秒内直接退出当前页面」，所以阻止阈值压到 8 秒。
  blockAfterReminds: 3,        // 连续提醒多少次后进入阻止
  blockAfterMs: 8000,          // 或走神累计多久进入阻止（8 秒，含宽限实际约 8.5~9 秒）

  // ---- 阻止动作（v1 D12）----
  lockEnabled: false,          // 锁屏是否启用（默认关，避免误锁）
  // 阻止时是否强制最小化整个浏览器。开启后不再先切回目标标签：
  // 目标在同一个 Edge 里时，直接最小化 Edge；目标在别的程序时仍切到目标程序。
  blockWholeBrowser: true,
  blockStage2Ms: 20000,        // 切窗口后多久升级（锁屏/引导结束）
  blockRepeatMs: 10000,        // 阻止后仍走神：每多久再强制一次（还原窗口就再收走）

  // ---- 分心站列表（v1 D17 默认全封，可增删）----
  distractSites: [
    'bilibili.com', 'b23.tv',
    'xiaohongshu.com', 'xhslink.com',
    'zhihu.com',
    'weibo.com', 'weibo.cn',
    'douyin.com', 'iesdouyin.com',
    'youtube.com', 'youtu.be',
    'tieba.baidu.com',
    'douyu.com', 'huya.com',
    'toutiao.com',
  ],

  // 浏览器内属于「目标」的站（优先级高于分心站，可留空）
  targetSites: [],

  // ================= v2：常开与双层 =================

  // V2-4 常开：启动即进入监督（「未开启」不再是合法常态）
  superviseOnBoot: true,
  // V4-1 启动即开块：开机自启不再只是「把程序挂起来」，而是直接开一个块，
  // 这样「启动」= 「监督生效」，不存在「程序开着但没在监督」的中间态。
  autoStartBlock: true,
  // 上次声明的任务：开机自动开块时复用它，省掉一次输入
  lastIntent: '',
  // V2-22 开机自启（注册表 HKCU Run 项）
  autostart: true,
  // V6：日切点（0 = 本地时间 00:00 算新的一天）
  dayBoundaryHour: 0,
  // V6：启动/跨天/唤醒后，检测到键鼠活动才自动开块（关掉则立即开块）
  autoBlockRequireActivity: true,
  // V6：检测到入站远程桌面会话时暂停监督（远程期间不计专注）
  remotePause: true,
  // 上次成功写入注册表 Run 项的命令行（V4-2：与期望值一致就跳过读取，
  // 正常开机 0 次 PowerShell 调用，只有命令真的变了才去改注册表）
  autostartApplied: '',
  // V7：上次成功登记的计划任务命令（每天 00:05 补跑 / 登录 / 解锁）
  autostartTaskApplied: '',

  // V2-7 / V2-8 块层
  blockTargetMs: 45 * 60000,   // 块目标时长（默认 45 分钟）
  blockMinMs: 25 * 60000,      // 块最小：不到不能正常结束（走摩擦才可作废）
  blockMaxMs: 90 * 60000,      // 块最大：到点强制结算（防「低效坚持」）

  // ================= v2：休息额度 =================

  // V3-1 / V3-2 休息额度：块内派生，块结束即释放，不继承
  // V3-8：起征点与 blockMinMs 故意对齐 —— 「有效块」= 「有额度」，不留空窗
  restStartMs: 25 * 60000,     // 专注超过这么久才开始有休息额度
  creditsCapMs: 25 * 60000,    // 单块额度上限（≈ 一次 90 分钟块的全部所得）
  // V5-1：结算一个块 = 开始休息（把挣到的休息真正发下去，见 Day.restUntil）。
  // 休息窗口结束后的「回来」宽限：这段时间里照常提醒，但不会立刻强制收走页面。
  restReturnGraceMs: 60000,
  // V2-19 非线性休息函数参数：break(T) = base + T^exp / div（分钟）
  breakFn: { base: 2, exp: 1.5, div: 37, minMin: 4, maxMin: 25 },

  // ================= v2：摩擦与边界 =================

  // V2-20 首次走神宽限（用户要求：一打开就让我写，别等）
  urgeGraceMs: 500,
  // V2-21 静默（开会/共享屏幕），必须写理由进日志
  silenceMs: 15 * 60000,
  // V2-22 结束/暂停的摩擦
  endCooldownMs: 3 * 60000,
  configCooldownMs: 60 * 1000,
  // V8：暂停监督期间每隔这么久提醒一次「已暂停多久，是否回到监管状态」
  pauseRemindMs: 30 * 60000,

  // V2-18 离开检测：PC 空闲多久算「离开」（不算走神，暂停计时）
  idleAwayMs: 5 * 60000,
  // 离开超过这么久 → 块中断结算
  awayBreakMs: 30 * 60000,

  // ================= V4-7：短时间来回切页面 =================
  // 专注态下浏览器 URL 在 switchWindowMs 内变了 switchThreshold 次 → 提醒 + 记录。
  // 口径说明见 src/switching.js 顶部注释（8 次 / 120 秒 ≈ 平均每 15 秒切一次）。
  switchWindowMs: 120000,
  switchThreshold: 8,
  switchCooldownMs: 180000,
};

const CONFIG_VERSION = DEFAULTS.configVersion;

/**
 * 配置迁移表。键 = 目标版本号；函数签名 (cfg, changes[]) 原地修改。
 *
 * 原则：**只强制覆盖「决定强制力」的键** —— 那是用户真正抱怨过的核心，
 * 留着旧值等于这次修复根本没生效。其余键保持用户原样，个性化设置不丢。
 */
const MIGRATIONS = {
  3: (cfg, changes) => {
    // v1 的默认是 90 秒 / 10 次提醒（≈30 秒），实测「根本没强制」。
    // 规则：**只收紧比新默认更松的值**。
    //   · 用户没动过 → 10 / 90000 都比新默认松 → 收紧到 3 / 8000
    //   · 用户自己调得更严（比如 2 次 / 5 秒）→ 原样保留
    //   · 用户调到 15 秒这种「比默认松」的值 → 收紧到 8 秒（他要的是「十秒内」）
    // 这样既修掉「改了默认值对老用户无效」，又不会踩掉用户更严的设置。
    const tighten = (key) => {
      const cur = cfg[key];
      const want = DEFAULTS[key];
      if (typeof cur === 'number' && typeof want === 'number' && cur > want) {
        changes.push(`${key}: ${cur} → ${want}（收紧到新默认）`);
        cfg[key] = want;
      }
    };
    tighten('blockAfterReminds');
    tighten('blockAfterMs');
  },

  // v4：新增「短时间来回切页面」相关键。新键由浅合并自动补默认值，
  // 这里不需要强制覆盖任何东西 —— 目的只是让文件被回写一次，用户能直接看到新键。
  4: () => {},

  // v5：新增「休息窗口结束后的回归宽限」（restReturnGraceMs）。
  // 同样不需要覆盖任何旧值，只是把新键写回文件里，方便用户自己调。
  5: () => {},

  // v6：新增跨天/自动开块/远程检测相关键。新键由浅合并自动补默认值，
  // 这里只把文件回写一次，让新键出现在 config.json 里。
  6: () => {},

  // v7：新增计划任务自动启动相关键。同样只回写文件，新键由浅合并补默认值。
  7: () => {},

  // v8：新增「阻止时强制最小化整个浏览器」。新键由浅合并自动补默认值。
  8: () => {},

  // v9：新增「暂停监督提醒间隔」（pauseRemindMs）。新键由浅合并自动补默认值。
  9: () => {},
};

/** 相对默认值被用户改过的键（日志排查用） */
function customizedKeys(cfg) {
  const out = [];
  for (const k of Object.keys(DEFAULTS)) {
    if (k === 'configVersion') continue;
    if (JSON.stringify(cfg[k]) !== JSON.stringify(DEFAULTS[k])) out.push(k);
  }
  return out;
}

/**
 * 加载配置。不存在则写入默认值；版本落后则跑迁移并回写。
 * @param {string} configPath
 * @returns {{cfg:object, migrations:string[], customized:string[]}}
 */
function loadConfig(configPath) {
  let user = {};
  let fresh = false;
  try {
    if (fs.existsSync(configPath)) {
      user = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } else {
      fresh = true;
      // 首次：写出默认配置，方便用户直接改
      try {
        fs.writeFileSync(configPath, JSON.stringify(DEFAULTS, null, 2), 'utf8');
      } catch (e) { /* 写不了就用内存默认值 */ }
    }
  } catch (e) {
    user = {}; // 配置损坏则用默认
  }

  // 浅合并（数组用用户的全量替换）
  const merged = Object.assign({}, DEFAULTS, user);
  const migrations = [];
  const from = Number(user.configVersion) || 0;

  if (from < CONFIG_VERSION) {
    for (let v = from + 1; v <= CONFIG_VERSION; v++) {
      if (MIGRATIONS[v]) MIGRATIONS[v](merged, migrations);
    }
    merged.configVersion = CONFIG_VERSION;
    if (!fresh) {
      try { saveConfig(configPath, merged); } catch (e) { /* 忽略 */ }
    }
  }

  return { cfg: merged, migrations, customized: customizedKeys(merged) };
}

/**
 * 保存配置回文件（用于「当场把当前站点加入白名单」等运行时修改）。
 * @param {string} configPath
 * @param {object} config 完整配置
 */
function saveConfig(configPath, config) {
  try {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { loadConfig, saveConfig, DEFAULTS, CONFIG_VERSION, MIGRATIONS, customizedKeys };

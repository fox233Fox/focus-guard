// 摩擦模块（V2-22）—— 纯逻辑，便于无头测试
//
// 三道摩擦：
//   改配置：60 秒冷却 + 抄写固定话 + 降级确认（逐项列出你要改什么）
//   结束/退出：3 分钟倒计时冷却 + 抄写「我确认放弃本次专注」
//              （V5-2 分级：今天已经达标 → 冷却 0 + 免抄写，只留一句理由）
//   首次走神宽限默认 0.5 秒（在 block.js 里）
//
// 设计原则：摩擦的目的不是拦住你，是让你在冲动时刻「看见自己正在做什么」。
// 所以除了冷却，还必须让你逐项看见「你在把哪个参数调松」。

/** 抄写用的固定话 */
const PHRASES = {
  end: '我确认放弃本次专注',
  quit: '我确认关闭专注监督',
  config: '我确认降低专注强度',
};

/**
 * V5-2：收工 / 退出的摩擦分级。
 *
 * 用户实测原话：「关闭还是需要 3 分钟加抄写，这个应该是我没达到 25 分钟专注就关闭的
 * 半提醒半惩罚性质的措施，而不是我专注了一天，最后我要关电脑了还得等 3 分钟加抄写」。
 *
 * 所以判据只有一条：**今天是否已经达标**（见 Day.workDoneToday）。
 *   · 未达标 → 3 分钟冷却 + 抄写（拦住冲动关掉监督的人）
 *   · 已达标 → 冷却 0 + 免抄写，只留「为什么现在收工」的一句话（记录仍在，代价归零）
 *
 * @param {'dayEnd'|'quit'} kind
 * @param {boolean} workDone 今天是否已达标
 * @param {object} [cfg] 需要 endCooldownMs
 * @returns {{kind:string,title:string,desc:string,phraseKey:string,cooldownMs:number,askReason:boolean}}
 */
function closingSpec(kind, workDone, cfg) {
  const cd = (cfg && typeof cfg.endCooldownMs === 'number') ? cfg.endCooldownMs : 3 * 60000;
  const light = !!workDone;

  if (kind === 'quit') {
    return light
      ? {
          kind: 'quitOk',
          title: '今天已经达标，确认退出？',
          desc: '你已经完成过有效专注，退出不再需要冷却和抄写。当天数据会保存。',
          phraseKey: '',
          cooldownMs: 0,
          askReason: false,
        }
      : {
          kind: 'quit',
          title: '确认关闭 Focus Guard？',
          desc: '今天还没有达到 25 分钟有效专注。关闭程序后监督完全停止，休息额度清零。',
          phraseKey: 'quit',
          cooldownMs: cd,
          askReason: false,
        };
  }

  return light
    ? {
        kind: 'dayEndOk',
        title: '今天已经达标，确认收工？',
        desc: '收工后监督关闭。你已经完成过有效专注，这里不再冷却、不用抄写，只留一句为什么收工。',
        phraseKey: '',
        cooldownMs: 0,
        askReason: true,
      }
    : {
        kind: 'dayEnd',
        title: '确认收工？',
        desc: '今天还没有达到 25 分钟有效专注。收工后监督会关闭，「未开启」会记进当日数据。这是让你看见自己在放弃什么。',
        phraseKey: 'end',
        cooldownMs: cd,
        askReason: true,
      };
}

/**
 * 倒计时冷却。
 * 用注入的 now，便于测试。
 */
class Cooldown {
  constructor(ms) {
    this.ms = ms;
    this.startedAt = 0;
  }

  start(now) {
    this.startedAt = now;
  }

  cancel() {
    this.startedAt = 0;
  }

  active() {
    return this.startedAt > 0;
  }

  /** 剩余毫秒；已结束返回 0 */
  remaining(now) {
    if (!this.startedAt) return 0;
    return Math.max(0, this.startedAt + this.ms - now);
  }

  done(now) {
    return this.active() && this.remaining(now) === 0;
  }
}

/** 归一化：去空格、去标点、全角转半角，避免抄写因格式卡住 */
function normalize(s) {
  return String(s || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?"'“”‘’]/g, '')
    .trim();
}

/**
 * 校验抄写内容是否与固定话一致。
 * @param {string} input 用户输入
 * @param {string} phraseKey PHRASES 的键
 */
function verifyPhrase(input, phraseKey) {
  const expect = PHRASES[phraseKey];
  if (!expect) return false;
  return normalize(input) === normalize(expect);
}

// 方向规则：值往哪个方向变算「放松」
//   'lower'  → 调低算放松（如连续提醒次数、走神累计触发时长）
//   'higher' → 调高算放松（如块最大时长、最小兑换）
const DIRECTION = [
  // 这几个是「阈值」，调高 = 更晚才动手 = 放松
  { key: 'blockAfterReminds', label: '连续提醒次数', weaken: 'higher' },
  { key: 'blockAfterMs', label: '走神累计触发', weaken: 'higher' },
  { key: 'urgeGraceMs', label: '走神宽限', weaken: 'higher' },
  { key: 'blockMaxMs', label: '块最大时长', weaken: 'higher' },
  // V4-7：切换检测调松 = 更晚才提醒
  { key: 'switchThreshold', label: '切换次数阈值', weaken: 'higher' },
  { key: 'switchWindowMs', label: '切换统计窗口', weaken: 'higher' },
  { key: 'switchCooldownMs', label: '切换提醒冷却', weaken: 'higher' },
  // 这几个是「开关/上限」，调低 = 放松
  { key: 'lockEnabled', label: '锁屏', weaken: 'lower' },
  { key: 'blockWholeBrowser', label: '阻止时最小化整个浏览器', weaken: 'lower' },
  { key: 'superviseOnBoot', label: '开机常开监督', weaken: 'lower' },
  { key: 'autoStartBlock', label: '启动即开块', weaken: 'lower' },
  // V6：打开「等键鼠活动再开块」/「远程时暂停」= 放松监督，需摩擦确认
  { key: 'autoBlockRequireActivity', label: '等键鼠活动再开块', weaken: 'higher' },
  { key: 'remotePause', label: '远程桌面时暂停', weaken: 'higher' },
  // V8：暂停提醒间隔调长 = 更少提醒 = 放松
  { key: 'pauseRemindMs', label: '暂停提醒间隔', weaken: 'higher' },
  // 额度上限调高 = 能囤更多休息 = 放松
  { key: 'creditsCapMs', label: '休息额度上限', weaken: 'higher' },
  { key: 'blockMinMs', label: '块最小时长', weaken: 'lower' },
  // 额度起征时长调低 = 更早拿到休息额度 = 放松
  { key: 'restStartMs', label: '额度起征时长', weaken: 'lower' },
];

/** 把毫秒/布尔/数字转成可读字符串 */
function fmtValue(key, v) {
  if (typeof v === 'boolean') return v ? '开' : '关';
  if (typeof v !== 'number') return String(v);
  if (/Ms$/.test(key)) {
    const mins = v / 60000;
    if (mins >= 1) return `${Number.isInteger(mins) ? mins : mins.toFixed(1)} 分钟`;
    return `${Math.round(v / 1000)} 秒`;
  }
  return String(v);
}

/**
 * 对比两份配置，列出所有变化，并标记哪些是「放松强度」。
 * @param {object} before
 * @param {object} after
 * @returns {Array<{key,label,before,after,weakening}>}
 */
function diffConfig(before, after) {
  const out = [];
  const seen = new Set();

  for (const rule of DIRECTION) {
    const b = before[rule.key];
    const a = after[rule.key];
    if (b === a || b === undefined || a === undefined) continue;
    seen.add(rule.key);
    const weakened = rule.weaken === 'lower' ? a < b : a > b;
    out.push({
      key: rule.key,
      label: rule.label,
      before: fmtValue(rule.key, b),
      after: fmtValue(rule.key, a),
      weakening: weakened,
    });
  }

  // 白名单：加站 = 放松（更多站被放行）
  const tb = Array.isArray(before.targetSites) ? before.targetSites : [];
  const ta = Array.isArray(after.targetSites) ? after.targetSites : [];
  const added = ta.filter((s) => !tb.includes(s));
  const removed = tb.filter((s) => !ta.includes(s));
  if (added.length || removed.length) {
    out.push({
      key: 'targetSites',
      label: '白名单站点',
      before: `${tb.length} 个`,
      after: `${ta.length} 个` + (added.length ? `（新增 ${added.join(', ')}）` : '') +
             (removed.length ? `（移除 ${removed.join(', ')}）` : ''),
      weakening: added.length > 0,
    });
  }

  // 分心站：删站 = 放松
  const db = Array.isArray(before.distractSites) ? before.distractSites : [];
  const da = Array.isArray(after.distractSites) ? after.distractSites : [];
  const dAdded = da.filter((s) => !db.includes(s));
  const dRemoved = db.filter((s) => !da.includes(s));
  if (dAdded.length || dRemoved.length) {
    out.push({
      key: 'distractSites',
      label: '分心站',
      before: `${db.length} 个`,
      after: `${da.length} 个` + (dRemoved.length ? `（移除 ${dRemoved.join(', ')}）` : '') +
             (dAdded.length ? `（新增 ${dAdded.join(', ')}）` : ''),
      weakening: dRemoved.length > 0,
    });
  }

  return out;
}

/** 只要有一条放松，就算「降级」 */
function isWeakening(changes) {
  return (changes || []).some((c) => c.weakening);
}

module.exports = {
  Cooldown, PHRASES, verifyPhrase, normalize, diffConfig, isWeakening, fmtValue, closingSpec,
};

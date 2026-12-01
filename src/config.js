// 配置模块 —— 把所有可调参数抽到 config.json，用户可自由调整（对齐「自由决定范围/力度」）
// 首次运行生成默认 config.json；之后读取用户改过的值。

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  // 主程序本地端口（扩展上报 URL 用）；被占用时程序会自动往后试几个
  port: 17651,

  // 提醒（D10）
  remindIntervalMs: 4000,      // 提醒重复间隔（毫秒），越小越频繁
  remindMaxLevel: 4,           // 提醒视觉/声音分级上限
  remindText: '你走神了，请及时回到', // 提醒卡主文案（可自定义）

  // 阻止触发（D11）—— 调小可快速测试
  blockAfterReminds: 10,       // 连续提醒多少次后进入阻止（默认10次≈40秒）
  blockAfterMs: 90000,         // 或走神累计多久进入阻止（默认90秒）

  // 阻止动作（D12）
  lockEnabled: false,          // 锁屏是否启用（默认关，避免误锁）
  blockStage2Ms: 20000,        // 切窗口后多久升级（锁屏/引导结束）
  blockStage3Ms: 20000,        // 再多久引导结束

  // 分心站列表（D17 默认全封，可增删）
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
};

/**
 * 加载配置。configPath 指定 config.json 位置；不存在则写入默认值。
 * @param {string} configPath
 * @returns {object} 合并后的完整配置
 */
function loadConfig(configPath) {
  let user = {};
  try {
    if (fs.existsSync(configPath)) {
      user = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } else {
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
  return merged;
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

module.exports = { loadConfig, saveConfig, DEFAULTS };
#!/usr/bin/env node
// 计划任务自动启动 —— 真机往返验证（需要在沙箱外运行）
//   node tools/verify-task.js            注册并读回确认（保留任务）
//   node tools/verify-task.js --remove   删除任务
// 注册用的命令和程序自启时完全一致：electron.exe + 项目目录 + Chromium 开关 + user-data-dir + --auto-start

const path = require('path');
const { buildTaskCommand, setScheduledTask, getScheduledTask, splitCommand, TASK_NAME, TASK_TIME } = require('../src/autostart');

const root = path.resolve(__dirname, '..');
const exe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const userData = path.join(root, '.user-data');
const runCmd = `"${exe}" "${root}" --no-sandbox --disable-gpu --disable-gpu-sandbox --disable-software-rasterizer --in-process-gpu "--user-data-dir=${userData}"`;
const taskCmd = buildTaskCommand(runCmd);

(async () => {
  if (process.argv.includes('--remove')) {
    const ok = await setScheduledTask('');
    const after = await getScheduledTask();
    console.log(ok ? '已删除计划任务' : '删除失败');
    console.log('读回：', after === null ? '（不存在）' : after);
    process.exit(ok && after === null ? 0 : 1);
  }
  console.log('任务名：', TASK_NAME, ' 每日触发：', TASK_TIME);
  console.log('注册命令：', taskCmd);
  const ok = await setScheduledTask(taskCmd);
  console.log('setScheduledTask →', ok);
  const now = await getScheduledTask();
  const { exe: e, args } = splitCommand(taskCmd);
  const expected = `ok|${e}|${args}`;
  console.log('读回：', now);
  console.log('期望：', expected);
  const landed = now === expected;
  console.log(landed ? '✓ 计划任务已注册，命令与期望一致' : '✗ 计划任务未注册或命令不一致');
  process.exit(ok && landed ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

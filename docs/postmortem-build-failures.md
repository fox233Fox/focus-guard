# 构建失败复盘与永久约束 (Focus Guard)

> 目的：把 step-0 spike 实际踩到的坑固化为**永久约束**，保证后续开发不再重复失败。
> 关联决策：`docs/decisions-focus-guard.md` 的 D26/D27。

---

## 一、四层根因（按发生层级排列）

### 第 1 层：PowerShell 执行策略
- **现象**：`npm : 无法加载文件 D:\nodejs\npm.ps1，因为在此系统上禁止运行脚本`
- **根因**：Windows 默认执行策略禁止运行 `.ps1` 脚本；`npm` 在 PowerShell 下默认解析到 `npm.ps1`。
- **永久约束**：本机一切 npm 操作**一律用 `npm.cmd`**，不直接敲 `npm`。

### 第 2 层：npm 缓存目录只读
- **现象**：`npm error EPERM ... D:\nodejs\node_cache\_cacache\tmp\...`
- **根因**：npm 全局缓存 `D:\nodejs\node_cache` 对当前进程**只读**，写缓存即 EPERM。
- **永久约束**：用环境变量 `npm_config_cache` 把缓存指到**工程内可写目录**（如 `<项目>\.npm-cache`）。start.bat 已内置。

### 第 3 层：原生模块编译（最隐蔽、最致命）
- **现象**：`active-win` 安装时 node-gyp `not ok`，`node-pre-gyp build error`。
- **根因**：`active-win` 是原生 C++ 模块，安装需 node-gyp + **MSVC 构建工具**；本机未装 VS Build Tools，编译必失败。
- **永久约束**：**零原生依赖原则**。本机缺 MSVC 且缓存只读，任何需 node-gyp 原生编译的包都装不上。优先纯 JS；确需系统能力时用 **PowerShell 调 Win32 API**（零编译、Windows 自带）。
  - 已落地：前台窗口检测弃用 `active-win`，改 `src/foreground.js`（PowerShell + `user32.dll`）。

### 第 4 层：Electron 在 DSH 沙箱内起不来
- **现象**：双击无反应 / Electron 异常退出（score-bank 项目同样现象）。
- **根因**：DSH 沙箱拦截 Chromium 的 GPU/网络**沙箱子进程**；这些子进程在主进程代码运行**之前**即崩溃（拒绝访问 0x5）。
- **永久约束**：
  - 启动必须传 Chromium 开关：`--no-sandbox --disable-gpu --disable-gpu-sandbox --disable-software-rasterizer --in-process-gpu`。
  - 指定**工程内可写** `--user-data-dir`，避免 Chromium 写默认目录被拒。
  - **验证必须在沙箱外双击 start.bat**；沙箱内无法运行 Electron GUI（物理约束，非代码问题）。

### 第 5 层：electron 报「Unable to find Electron app / Cannot find module」
- **现象**：electron.exe 能启动（二进制正常），但弹错 `Unable to find Electron app at <dir>` / `Cannot find module '<dir>'`；扩展 popup 显示「主程序：未连接」。
- **根因**：**工程根目录的 `package.json` 丢失**。electron 加载 app 完全依赖 `<appdir>/package.json` 的 `main` 字段定位入口；package.json 不在 → 无法定位 app → 报「Cannot find module」。
- **环境异常**：`package.json` / `start.bat` / `README.md` 三个**根目录文件曾凭空消失**（子目录 `src/`、`extension/` 文件完好）。疑与环境状态切换/工作区同步有关，非代码或用户操作问题。
- **永久约束**：
  - electron 启动前**必须确认 `<appdir>/package.json` 存在且 `main` 指向的文件存在**。
  - 若报「Cannot find module '<dir>'」，第一反应查 package.json 是否还在，而不是查 electron.exe。
  - 重建文件后**必须读回验证持久化**（本工程已发生过写入后丢失）。
- **诊断命令**：`cmd /c "dir /a <appdir>"`（含隐藏）核对根目录文件是否齐全；`Get-Content package.json -Raw | ConvertFrom-Json` 验证 main 字段可解析。

---

## 二、共性教训

1. **3/4 个坑在沙箱内即可发现并绕过**（第 1/2/3 层）；只有第 4 层（Electron GUI）必须沙箱外实跑。
2. **「零原生依赖」是本机最高优先级约束**——第 3 层是最易反复踩、最难排查（编译错误信息冗长且误导）的坑，立为硬原则可一次性消掉。
3. **npm 三件套固定动作**：`npm.cmd` + 工程内缓存 + 不装原生包。已固化进 start.bat，新项目照抄即可。

---

## 二B、第 6 层：Electron 内置 Node ≠ 系统 Node（node:sqlite 盲区）
- **现象**：`Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite`，主进程启动即崩（store.js:4 require 处）。
- **根因**：**Electron 内置的 Node 版本与系统 Node 不同**。`node:sqlite` 需 Node ≥22.5；系统 Node 是 26（有），但 **Electron 33 内置 Node 20（没有）**。在沙箱用系统 Node 测 store 通过、却在 Electron 里崩——**测试环境与运行环境 Node 版本不一致**导致的盲区。
- **永久约束**：
  - Electron 主进程代码**只用跨版本稳定的核心模块**（fs/path/http 等），**避免用版本敏感的内置模块**（`node:sqlite`、`node:fetch` 等新 API）。
  - 本项目持久化改用**纯 JSON 文件**（数据量极小，足够且零依赖、零版本风险）。
  - 沙箱内测逻辑时，**不要误以为系统 Node 通过 = Electron 里也通过**；涉及 Electron 运行时的能力（内置模块、Chromium API）必须在 Electron 里验证。
- **诊断**：启动即崩且指向 `require` 某内置模块 → 先查「该模块在 Electron 内置 Node 版本里是否存在」，而非查代码逻辑。

---

## 二C、第 7 层：自己弹窗抢焦点，重置自己的计时（自相矛盾）
- **现象**：提醒卡一弹，控制台就打印「非浏览器应用 electron → 默认放行」，走神计时被清零；阻止升级永远触发不了。用户观察到「换网站走神就重新计算」。
- **根因**：提醒卡 `alwaysOnTop` 弹出时**抢走前台焦点** → 前台变成 Focus Guard 自己的窗口（进程 `electron`）→ 被判定为「非浏览器 → 放行 = 专注」→ **走神 streak 被清零**。更糟：阻止兜底「强制置顶提醒卡」也抢焦点→又重置→阻止永远升不上去。**自己弹窗把自己打断。**
- **永久约束**：
  - 提醒卡用 **`showInactive()`**（不抢前台焦点），前台仍留在分心站。
  - 判定前加 **`isOwnWindowFocused()` 保护**：前台是自己的窗口时**不算「回到专注」**，维持当前走神计时。
  - 兜底强制置顶（`forceReminderFront`）是**唯一**故意抢焦点的场景，且配合 isOwnWindowFocused 保护不会重置计时。
- **通用教训**：监督类程序**自己的 UI 干预不能被自己的检测逻辑当成「用户行为」**，否则干预越强、越自我抵消。凡是会改变前台焦点的干预，都要在判定里排除自身。
- **附带**：Electron `Tray` **没有 `flash()` 方法**（会 `tray.flash is not a function`）；任务栏闪烁用 `BrowserWindow.flashFrame(true)`。

---

## 二D、第 8 层：端口被旧实例占用 → 扩展连不上 → 提醒全部失效
- **现象**：重启程序后 `[HTTP] 启动失败: listen EADDRINUSE: address already in use 127.0.0.1:17651`；随后切到 Edge 分心站**连提醒都没有**，日志全是「前台 msedge，无标签页信息 → 不误判」。
- **根因**：上一次的 Focus Guard **没退干净，仍占着 17651 端口**。连锁反应：① 新实例 HTTP 起不来；② 扩展上报 URL 连不上 → 主程序收不到任何标签页 URL；③ `lastTab` 恒为空 → 走神判定拿不到 URL → 全部判「不误判/专注」。**提醒、阻止全部静默失效。**
- **永久约束**：
  - 主程序启动若端口被占，**自动往后试备用端口**（17651→17660），不要直接失败。
  - 扩展**不要硬编码端口**：启动/重连时**扫描端口范围 + `/ping` 探测**（返回 `name==='focus-guard'` 即命中）自动发现主程序；连接断开清空缓存端口、下次重扫。
  - 主程序控制台 `[HTTP]` 那行**必须打印实际监听端口**，方便排查。
- **诊断**：见 `EADDRINUSE` → 先杀残留进程（任务管理器结束所有 Electron/Focus Guard；或 `for /f "tokens=5" %a in ('netstat -ano ^| findstr 17651') do taskkill /PID %a /F`），再重启。
- **通用教训**：本地「主程序+扩展」架构里，扩展与主程序的**端口协商**必须容忍主程序多实例/重启，否则一次没退干净就让整套监督静默失效（比崩溃更危险，因为不报错）。

---

## 三、后续开发的预防清单（每次新建项目先过一遍）

- [ ] 用 `npm.cmd`，不敲裸 `npm`。
- [ ] 设 `npm_config_cache` 到工程内目录。
- [ ] 选依赖时**先确认是否需原生编译**（含 `node-gyp`/`prebuild`/`.node` 的包慎用）；能用纯 JS / PowerShell Win32 替代就替代。
- [ ] Electron 项目：start.bat 带全套 Chromium 开关 + 工程内 `--user-data-dir`。
- [ ] Electron GUI 验证一律**沙箱外双击**，沙箱内只做逻辑/语法层验证（`node --check`、stub 测试）。

---

## 变更记录
- 2026-12-01 step-0 spike 构建，实测踩到 4 层坑，固化为本文档永久约束。
# fosu

**简体中文** | [English](README_EN.md)

轻量级 **osu!stable** 本地快捷倍速工具（纯 Node.js + FFmpeg，零第三方 npm 依赖）。

> **安全说明**：纯本地文件操作，**不注入、不修改游戏内存**；变速后的 `.osu` 哈希与原谱不同，**不会提交成绩到 Bancho**，还原原谱后即可恢复正常排名游玩。

结合「原地覆写免 `F5`」与「同目录永久倍速版本」，让你改完倍速就能直接玩，下次启动 osu! 时也能直接选并**完整保留本地成绩**。

## 核心特性

- **免刷新即刻游玩 + 退 osu! 后整理永久副本**：每次变速会把**逐字节完全一致**（MD5 相同）的 `.osu` 原地覆写到原谱路径并保持原文件时间戳（无需在 osu! 内按 `F5` 即可直接游玩，且不触发 osu! 自动刷新）；永久倍速副本 `[难度 1.20x].osu` 先暂存于 `data/staged/`，游玩结束后立即按原时间戳还原原谱，待 `osu!.exe` 退出后再自动整理写入 `Songs/`。
- **自动倍速模式（Auto-Rate）**：在网页或通过全局热键开启后，在 osu! 选歌界面切图即可自动防抖制作并应用目标倍速（快速滚图自动取消旧 FFmpeg 任务，跳过已生成的永久倍速副本）；游玩结束后自动还原，退出 osu! 时仅保留实际游玩过的版本并自动清理未游玩的草稿与音频。
- **成绩无缝保留**：还原原谱后，原谱在线/本地成绩完好无损；退出 osu! 整理副本后，下次启动识别到 `[难度 1.20x].osu` 时，因为 MD5 与之前原地游玩时完全一致，本地成绩自动继承。
- **收藏夹自动同步（`collection.db`）**：生成的倍速副本会自动继承原谱所属的 osu! 收藏夹（附带首次/滚动备份与原子写入）；若 `osu!.exe` 正在运行，会安全等待游戏退出后再自动落盘，避免被 osu! 退出时覆盖。
- **自动备份与还原**：首次变速自动备份原 `.osu` 到 `data/backups/`，支持单张还原、一键全部还原、游玩后自动还原，以及退出 `fosu` 时自动还原原谱（保留已生成的永久倍速版本）。
- **分倍速本地成绩汇总**：只读解析 osu! 的 `scores.db`（支持缓存加速），在同一页面汇总查看原谱与所有倍速版本的 Acc、分数、Combo、判定与时间。
- **实时跟随当前谱面**：优先通过 `tosu` WebSocket（`/websocket/v2`）及 HTTP（`/json/v2`，兼容 `gosumemory` `/json`）在选歌与游玩界面实时同步；未运行 `tosu` 时自动回退读取 `osu!.exe` 窗口标题（进图/编辑时同步）；支持网页内一键启动 `tosu.exe`。
- **游戏内叠加层 + Windows 全局热键**：内置 `tosu` Counter（`tosu-overlay/fosu-hud/`，启动时自动同步更新已安装版本）和 Win32 `RegisterHotKey` 全局热键，无需切出 osu! 即可直接调倍速、应用、还原、切换音调与开关自动倍速；选歌界面实时显示目标倍速、覆写状态与本地最佳 Acc，进图游玩时自动淡出隐藏。
- **结构化日志与状态诊断**：运行日志按天写入 `data/logs/fosu-YYYY-MM-DD.jsonl`，内置只读诊断工具（`npm run diagnose` / `GET /api/diagnostics`）检查原谱备份、暂存文件、文件夹重复 MD5、`collection.db` 与 `osu!.db` 一致性。
- **递归扫描 & 防乱码**：支持 `Songs/` 下多层分类子目录与符号链接；列表直接读取 `.osu` 内的 UTF-8 `[Metadata]`，避免 Windows 解压导致的日文/中文文件名乱码。
- **音频缓存与占用容错**：使用 `ffmpeg` 生成独立变速音频（临时文件写入 `data/tmp/` 避免污染 `Songs/`，支持变调 / 保持音调 `atempo` 链），相同倍速自动复用缓存；删除版本时若音频正被 osu! 占用（`EBUSY`），仍会正常删除 `.osu` 版本并给出提示。
- **中 / 英双语界面**：右上角一键切换简体中文 / English，首次访问自动匹配浏览器语言并通过 `localStorage` 记忆选择。

## 环境要求

- **Node.js** 18+（推荐 20/22/24）
- **FFmpeg**（`ffmpeg` / `ffprobe` 已加入系统 `PATH`）
- （可选）[tosu](https://github.com/tosuapp/tosu)（用于选歌界面实时同步当前谱面）

Windows 可直接用 `winget` 一键安装依赖：

```powershell
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg
```

## 快速开始

双击 [start.bat](start.bat)，或在终端运行：

```powershell
node src/server.js
```

浏览器打开 `http://127.0.0.1:3721`，在右上角 **「设置」** 中填入 osu! 安装目录（以及可选的 `tosu` 目录）即可使用。

## 快捷键

### Windows 全局热键（在 osu! 游戏内免切屏操作，支持在设置中一键切换预设或自由录制）

默认采用 **「方向键 + F键」** 方案（非字符键，**不会触发 osu! 选歌界面的谱面搜索框**）：

- `Alt + ←` / `Alt + →`：目标倍速 `±0.05x`
- `Alt + ↓` / `Alt + ↑`：目标倍速 `±0.01x`
- `F6`：应用目标倍速到当前选中谱面并生成永久版本
- `F7`：还原当前谱面原谱（保留已生成的永久倍速版本）
- `Alt + F6`：切换保持音调 / 变调
- `Alt + F7`：开关自动倍速模式（Auto-Rate）

在网页右上角点击 **「全局热键」** 或 **「设置」**，可以一键切换 **方向键 + F键** / **小键盘方案** / **经典 Ctrl+Alt**，或点击任意动作直接按下新的组合键重新绑定，保存后立即生效并同步显示在 HUD 叠加层底部。

### 网页内快捷键（非输入框状态下）

- `-` / `=`：倍速 `±0.05x`
- `[` / `]`：倍速 `±0.01x`
- `Enter`：应用当前倍速并生成永久版本
- `R`：还原当前原谱（保留已生成的永久倍速版本）

## 安装 tosu 游戏内叠加层（fosu-hud）

1. 在网页右上角 **「设置」** 中填好 `tosu` 目录，点击 **「安装 / 更新到 tosu」**（会自动复制到 `<tosu>/static/fosu-hud`）。
2. 确保 `<tosu>/tosu.env` 中开启了 `ENABLE_INGAME_OVERLAY=true` 并重启 `tosu`。
3. 进入 osu! 后按 `Ctrl + Shift + Space` 呼出 `tosu` 叠加层菜单，添加 **`fosu-hud`** 拖到合适角落即可（也可访问 `http://127.0.0.1:3721/hud` 在浏览器预览或用于 OBS）。

## 运行测试与诊断

```powershell
npm test
```

检查本地状态、暂存文件、`osu!.db` 与 `collection.db` 一致性（只读）：

```powershell
npm run diagnose
```

## 项目结构

```text
fosu/
├── public/index.html             # 单文件 Web UI
├── tosu-overlay/fosu-hud/        # tosu 游戏内叠加层（符合 tosuapp/counters 规范：metadata.txt、settings.json、js/socket.js 等）
├── src/
│   ├── server.js                 # 本地 HTTP / SSE 服务、Origin 校验与退出整理
│   ├── hudController.js          # 共享 HUD 状态、tosu WebSocket、Auto-Rate 与热键调度
│   ├── hotkeys.js                # Windows 全局热键管理
│   ├── hotkeyDefs.js             # 热键解析、预设方案与默认键位
│   ├── win-hotkeys.ps1           # Win32 RegisterHotKey 辅助脚本
│   ├── manager.js                # 备份/还原、暂存与退出整理、Songs 递归扫描、成绩汇总
│   ├── osuParser.js              # 确定性 .osu 倍速转换与 MD5 计算
│   ├── audio.js                  # FFmpeg 变速音频生成、可中止取消与缓存
│   ├── scoresDb.js               # osu! scores.db 只读二进制解析（含索引缓存）
│   ├── collectionDb.js           # osu! collection.db 安全二进制读写与收藏夹同步
│   ├── nowPlaying.js             # tosu / 窗口标题实时谱面识别
│   ├── diagnostics.js            # 只读状态 / osu!.db / collection.db 一致性诊断
│   └── logger.js                 # 结构化 JSONL 日志（滚动与按天清理）
├── test/
│   ├── run.js                    # 单元测试
│   └── integration.js            # 集成测试（mock tosu HTTP/WS、Auto-Rate、诊断）
└── start.bat                     # Windows 一键启动脚本
```

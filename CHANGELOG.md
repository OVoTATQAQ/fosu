# 更新日志 / Changelog

本文件记录 fosu 的主要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [未发布]

### 修复
- **故事板时间轴随倍速缩放**：`.osu` 内嵌故事板现在会正确变速，包括缩进的命令（`F` / `M` / `MX` / `MY` / `S` / `V` / `R` / `C` / `P`）、循环 `L`、触发器 `T`、`Sample` 音效事件，以及 `Animation` 的帧间隔；同时保留原有缩进（嵌套层级）。外部 `.osb` 文件由同一谱面集的所有难度共享，因此仍不修改。
- **Taiko 的 OD 缩放公式**：开启「缩放 AR/OD」后，Taiko 改用自己的 GREAT 判定窗口公式 `50 − 3·OD`，不再错误套用 osu!standard 的 `80 − 6·OD`；Catch 没有 OD 判定窗口，现在保持原 OD 不变。
- **`BeatmapSetID: 0`** 不再被误判成 `-1`。

### 兼容性
- 没有故事板的谱面生成结果**逐字节不变**（MD5 一致），已有的永久倍速副本和本地成绩不受影响。
- 带内嵌故事板的谱面，以及开启「缩放 AR/OD」的 Taiko / Catch 谱面，新生成副本的 MD5 会和旧版本不同（属于正确性修复）。

## [1.2.0] - 2026-12-08

> PR #2、#3

### 变更
- 按 tosuapp/counters 规范重构 `tosu-overlay/fosu-hud`：拆分为 `index.html`、`index.js`、`styles/main.css`、`settings.json`、`README.md`、`LICENSE`，以及官方未压缩的 `js/socket.js`（`api_v2` WebSocket 只订阅 `state` 过滤字段）。
- 安装和更新叠加层时，会递归复制、同步嵌套的资源文件。
- `src/server.js` 提供 `/hud/` 及其嵌套静态资源（`/hud` 自动重定向），并防止路径穿越。
- 按 counters 评审意见打磨 HUD：`authorLinks` 改为指向作者主页；`language` 设置改成下拉选项（auto / en / zh）；用一次性定时器替代每秒轮询。
- 版本号升到 1.2.0。

## 1.2.0 之前 - 2026-12-08

> 初始开发阶段，由 PR #1 合并

### 安全与稳定性（`cfb2f71`）
- 收紧本地 API 的 CORS/Origin 校验：会修改数据的路由只允许同源请求；只读 HUD 路由额外允许 loopback、tosu 和 `file://` 来源；`/api/launch-tosu` 和 `/api/open-folder` 增加目标校验。
- 修复 1.00x 无法应用、`autoRateDebounceMs` 显式设为 0 不生效、`scores.db` 判定数和 maxCombo 应按 uint16 解析，以及 Windows 路径大小写不一致导致状态分裂等问题。
- 读取 `scores.db` / `collection.db` 时按文件 stat 校验缓存。

### 自动倍速、退出整理与诊断（`1c52875`）
- 原地覆写和还原时保留 `.osu` 及所在文件夹的 mtime，FFmpeg 临时文件改写到 `data/tmp/`，避免 osu! 在游戏过程中自动刷新谱面。
- 新增 **自动倍速模式（Auto-Rate）**：切图后防抖生成，快速滚图时用 AbortSignal 取消旧任务，跳过已存在的永久副本；支持在网页、HUD 或按 `Alt+F7` 开关；通过 tosu v2 WebSocket 监听，失败时回退到 HTTP 轮询。
- 游玩结束后立即还原原谱；永久 `.osu` 的写入和 `collection.db` 同步推迟到 osu! 退出后执行，只保留实际游玩过的副本或手动生成的副本。
- 新增结构化 JSONL 日志（`src/logger.js`）、只读诊断工具（`src/diagnostics.js`）和端到端集成测试。

### HUD 叠加层、全局热键与收藏夹同步（`2db57c1`）
- 新增 tosu 游戏内叠加层 `fosu-hud`（SSE 状态同步、进图游玩时自动淡出、一键安装）。
- 新增零依赖的 Windows 全局热键（Win32 `RegisterHotKey`），默认方案为「方向键 + F 键」，支持录制自定义组合键。
- 开启 KP（保持音调）或 Scaled（缩放 AR/OD）时，避免同一倍速的文件名冲突。
- 新增安全的 `collection.db` 二进制同步（备份、往返校验、原子写入，osu! 运行时等待其退出后再写入）。

### 文档与许可（`b375b64`、`23991ce`、`6f61bad`、`41ae35a`）
- 网页界面支持中 / 英切换（自动匹配浏览器语言，并用 `localStorage` 记住选择）。
- 新增英文 README 和语言切换链接、MIT 许可证、安全说明，以及 `winget` 安装依赖的说明。

### 初始版本（`0c6bebc`）
- 确定性的 `.osu` 和 FFmpeg 音频变速：原地覆写 + 永久副本（两者 MD5 相同）。
- 自动备份 / 还原，只读汇总 `scores.db` 本地成绩。
- 通过 tosu / gosumemory 实时同步当前谱面，未运行时回退读取 `osu!.exe` 窗口标题。
- 递归扫描 Songs 目录、按 UTF-8 显示元数据、处理音频文件被占用（EBUSY）的情况。

# AI Session Manager

面向 macOS 的 AI 会话与本地文件自动清理管理器，统一支持 **Codex**、**Google Antigravity** 与 **DeepSeek Harness (DSH)**。

> A fast, zero-dependency macOS background service + native SwiftUI menu bar & management app that ties AI conversation lifecycles to local workspace files, historical versions, and macOS Trash recovery across Codex, Google Antigravity, and DeepSeek Harness (DSH).

## 核心能力

- **三端统一自动同步**：自动发现本机已安装的 Codex、Google Antigravity 与 DeepSeek Harness（DSH），监控新建、归档、恢复与删除状态变化；不修改软件核心源码，采用官方接口/Hook/插件 + 只读多信号校验。
- **双层隔离目录与安全边界**：有项目时在项目内创建 `.ai-sessions/active/<tool>/<session-id>/`（自动写入 `.git/info/exclude` 不污染 Git），无项目或系统目录自动兜底 `~/AI-Sessions/`；项目正式源码、用户原始文件、受保护规则与跨会话引用文件永久免删。
- **自动版本快照与原生废纸篓恢复**：会话目录内同一文件自动保留「当前文件 + 最近 3 个历史版本」；删除会话经多信号确认与冷静期后通过原生 macOS `FileManager.trashItem` 移入系统废纸篓，随时可一键原位还原（冲突自动保留双方）。
- **已删历史对话比对与空间统计**：对比各软件当前列表与磁盘残留，支持按对话与文件粒度勾选移入废纸篓；统计每条对话真实占用空间（含 `.jsonl.zst` 压缩记录），支持按占用空间排序。
- **原生 macOS 图形界面 + 极低占用**：自带原生 SwiftUI 5 页签管理窗口（总览、已删对话清理、全部对话、清理记录与撤回、偏好设置）、顶部菜单栏图标、61 KB 预编译原生助手 `aism-native` 以及 `launchd` 开机自启。
- **零外部运行依赖**：纯 TypeScript + Node.js 内置 `node:sqlite` + 原生 Swift/AppKit/SwiftUI。

## 快速安装（推荐）

需要 **macOS 14+** 与 **Node.js 22.19+ / 24+**。

1. 前往本仓库 **Releases** 页面下载 `AI-Session-Manager-macOS.zip` 并解压；
2. 双击 **`一键安装并自动扫描.command`**（或直接拖入 `~/Applications` 打开 `AI Session Manager.app` 点击「一键初始化并自动扫描」）；
3. 首次打开若遇 macOS 未公证提示，右键应用选择「打开」或在「系统设置 → 隐私与安全性」点击「仍要打开」即可。

## 从源码构建与测试

```bash
npm install
npm run build
bash scripts/build-release.sh   # 构建原生 App 与纯净分发包 release/AI-Session-Manager-macOS.zip
npm test                        # 运行全量单元、集成与属性测试
npm --prefix packages/dsh-bridge-plugin test
```

## 常用 CLI 命令（`ai-sm`）

```bash
ai-sm status                    # 查看守护进程与三端运行状态
ai-sm doctor                    # 体检三端安装、数据结构与健康状态
ai-sm dry-run                   # 只读预览扫描（零文件改动）
ai-sm mode <enforce|dry-run|paused>
ai-sm sessions --sort size      # 按占用空间查看全部对话
ai-sm orphans                   # 扫描已不在软件中的历史残留
ai-sm adopt-all                 # 一键惰性纳入历史对话（不建空目录）
ai-sm restore <id> --type action
ai-sm actions --clear           # 仅清空清理历史列表（不动任何文件）
ai-sm uninstall --keep-data     # 完整卸载并保留用户数据
```

## 安全机制

- **初次基线隔离**：首次扫描将既有历史会话标为未托管，绝不擅自删除历史文件。
- **多信号删除确认 + 冷静期**：绝不凭单文件消失判定删除，运行中会话禁止清理。
- **数据结构漂移单端熔断**：某软件升级导致存储结构变化时自动暂停该端清理并弹窗提醒，不影响另两款工具。
- **零遥测、零外联**：所有元数据与日志完全保存在本机 `~/Library/Application Support/ai-session-manager/`。

## License

[MIT](./LICENSE)

# AI Session Manager

**中文** · [English](#english)

> 删掉或归档 AI 对话时，自动帮你整理和清理留下的本地临时文件，释放硬盘空间、随时可从系统废纸篓一键还原。  
> 统一支持 **Codex**、**Google Antigravity** 与 **DeepSeek Harness (DSH)**（macOS）。

---

## 它解决什么问题？

平时用 AI 助手写代码、查资料、做分析时，经常会遇到这些烦心事：
- **对话删了，垃圾文件还在**：在软件里把旧对话删掉了，但硬盘里还残着一堆草稿、截图、中间产物和缓存，不知不觉吃掉好几个 GB。
- **文件越积越乱**：不同对话生成的临时文件混在项目目录里，分不清哪个还能用、哪个可以删，不敢随便清理。
- **怕误删正式文件**：手动清理时一不小心删错项目源码、客户原稿或还没交付的文件，找不回来。
- **软件不止一个**：同时用 Codex、Antigravity、DSH，每个软件存数据的地方都不一样，管理起来非常麻烦。

**AI Session Manager** 在后台默默帮你把「对话」和「文件」绑在一起：
- **聊完即隔离**：每个新对话都有独立的临时文件夹，不把正式项目目录弄乱（Git 仓库自动忽略，不会污染提交）。
- **删对话 = 自动清临时文件**：在原软件里归档对话，对应临时文件自动收进归档区；取消归档自动还原；删除对话后等 15 秒自动移入 **macOS 系统废纸篓**。
- **改坏了能反悔**：同一个文件反复改写时，自动保留最近 3 个历史版本；移入废纸篓的文件也能在窗口里一键原位还原。
- **翻出历史残留大户**：自动对比三款软件里当前还在的对话，找出「软件里早就删了、但硬盘里还占着空间」的旧残留，并列出每条对话占了多少 MB/GB，让你按需勾选清理。
- **正式文件永远安全**：项目正式目录里的源码、原稿、受保护文件和其他对话正在引用的文件，**绝不会**被自动删除。

---

## 怎么安装和使用？（3 步上手）

需要 **macOS 14 或更高版本**，以及 **Node.js 22.19+ / 24+**。

1. 打开右侧 **[Releases](https://github.com/mycs-1/ai-session-manager/releases/latest)** 页面，下载 `AI-Session-Manager-macOS.zip` 并解压。
2. 双击 **`一键安装并自动扫描.command`**（或把 `AI Session Manager.app` 拖进「应用程序」打开，点「一键初始化并自动扫描」）。
   > 首次打开若遇到 macOS 安全提示，右键点击应用选择「打开」，或在「系统设置 → 隐私与安全性」点「仍要打开」即可。
3. 装好后开机自动在后台运行，**平时完全不用管它**——正常在 Codex / Antigravity / DSH 里新建、归档、删除对话即可。需要查看空间占用、清理历史残留或还原误删文件时，点击屏幕右上角的菜单栏图标 → **「打开管理窗口…」**。

### 管理窗口里能做什么？
- **总览**：一眼看清三款软件是否正常、开启/暂停自动清理、立即扫描。
- **已删对话清理**：专门列出已从软件里删掉但硬盘还留着文件的旧对话，支持按对话勾选或全选，一键移入废纸篓。
- **全部对话**：查看每条对话目前占了多少空间，支持「按占用空间」排序快速揪出大文件，支持给单个文件加「保护防删」锁和回滚历史版本。
- **清理记录与撤回**：每条记录显示原始对话名和明确的操作来源框（**AI 删除** / **用户手动删除** / 具体规则名如 **规则：超历史版本上限**、**规则：删对话自动回收**），支持按软件与来源筛选、一键「还原」找回文件，或一键「清除记录」（只清列表不删文件）。
- **偏好设置**：可视化开关「开启文件历史版本备份」，调整删除等待秒数、保留版本数、大文件跳过阈值与永久免删路径规则。

### 文件历史版本备份怎么用？

在 AI 反复修改同一份临时文件（草稿、脚本、分析文档等）时，这个功能会自动帮你留底，改坏了随时回退：

1. **自动留底，不无限占空间**：每次文件内容发生实质变化，后台会自动把旧版本存进隐藏快照区，默认保留「当前最新文件 + 最近 3 个历史版本」，超出数量自动清理最旧的一份；超过阈值的大文件（默认 `50 MB`）自动跳过，防止撑爆硬盘。
2. **怎么查看和恢复旧版本**：点击菜单栏图标 → **「打开管理窗口…」** → **「全部对话」** → 选中对应对话 → 在右侧「关联文件」中点文件旁的 **「历史版本」** 展开 → 点 **「恢复到此版本」** 即可一键还原。
3. **不想用怎么关闭 / 怎么调份数**：进入 **「偏好设置」** → 关闭 **「开启文件历史版本备份」** 并点「保存设置」即可彻底停止生成新快照（也不再刷出「清理旧版本」记录，同时不影响正常的文件追踪与删对话回收）；开启时可自由调整保留份数（`1～50` 个）与跳过体积上限（`MB`）。
4. **在哪里看旧版本清理记录**：进入 **「清理记录与撤回」**，系统自动裁剪旧快照时会清晰标注 **`规则：超历史版本上限`**，与「AI 删除」「用户手动删除」一目了然地区分开。

---

## 常用终端命令（可选）

```bash
ai-sm status                    # 查看后台服务和三款软件状态
ai-sm sessions --sort size      # 按占用空间从大到小查看全部对话
ai-sm orphans                   # 扫描已删对话留下的本地残留
ai-sm adopt-all                 # 一键把旧对话纳入自动管理（不建空目录）
ai-sm restore <id> --type action # 从废纸篓原位还原
ai-sm uninstall --keep-data     # 完整卸载并保留你的所有文件
```

## 从源码构建（开发者）

```bash
npm install
npm run build
bash scripts/build-release.sh   # 构建原生 App 与便携安装包 release/AI-Session-Manager-macOS.zip
npm test
npm --prefix packages/dsh-bridge-plugin test
```

---

<a id="english"></a>

## English

> Automatically organize and clean up leftover local files when you archive or delete AI chats on macOS — freeing disk space while keeping everything recoverable via macOS Trash.  
> Built for **Codex**, **Google Antigravity**, and **DeepSeek Harness (DSH)**.

### What Problem Does It Solve?

When you use AI coding assistants every day, local clutter piles up fast:
- **Deleted chats leave gigabytes behind**: Removing an old conversation in the app often leaves drafts, scratch files, screenshots, and orphaned session data taking up gigabytes on disk.
- **Messy project folders**: Temporary files from different chats mix into your real projects, making it hard to know what is safe to delete.
- **Fear of accidental deletion**: Cleaning files manually risks deleting real source code, deliverables, or shared assets.
- **Multiple AI tools**: Codex, Antigravity, and DSH each store sessions differently, making manual cleanup tedious.

**AI Session Manager** runs quietly in the background on macOS and links every chat to its own local files:
- **Per-chat isolation**: Each new chat gets its own temporary folder (excluded via `.git/info/exclude` so Git stays clean), keeping your actual project folders tidy.
- **Archive & delete stay in sync**: Archive a chat in your AI app → its temporary files move to an archive folder. Unarchive → they return in place. Delete a chat → after a 15-second safety cooldown, its temporary files move to **macOS Trash** (never permanently wiped behind your back).
- **Undo mistakes anytime**: Keeps the latest 3 history versions of overwritten files, and lets you restore trashed files in place with one click.
- **Find hidden disk hogs & leftovers**: Compares what is currently in each app against what is still on disk, shows exact disk usage per conversation (including compressed `.jsonl.zst` logs), lets you sort by size, and lets you selectively trash leftover files from already-deleted chats.
- **Real project files are never touched**: Your project source files, original files, protected paths, and files referenced by other active chats are strictly protected from automatic deletion.

### Quick Start (3 Steps)

Requires **macOS 14+** and **Node.js 22.19+ / 24+**.

1. Download `AI-Session-Manager-macOS.zip` from **[Releases](https://github.com/mycs-1/ai-session-manager/releases/latest)** and unzip it.
2. Double-click **`一键安装并自动扫描.command`** (or drag `AI Session Manager.app` into `~/Applications`, open it, and click one-click setup).
   > On first launch, if macOS warns about an unnotarized app, right-click the app and choose **Open** (or allow it in **System Settings → Privacy & Security**).
3. That's it — it starts automatically at login. Use Codex, Antigravity, and DSH as usual, and click the top menu bar icon whenever you want to open the native management window, inspect disk usage, clean leftovers, or restore files.

### How File Version History Works

When an AI assistant (or you) overwrites the same working file repeatedly, version history acts as an automatic safety net:

1. **Automatic snapshots with a strict cap**: Every time a tracked session file changes, the previous content is saved automatically (keeping the current file + the latest 3 history snapshots by default). Older snapshots beyond the cap are pruned automatically, and large files above the threshold (default `50 MB`) are skipped.
2. **View & restore any version**: Open the management window → **All Conversations** → select a conversation → expand **Version History** next to a file → click **Restore to this version**.
3. **Turn it off or customize limits**: Go to **Preferences** → toggle **Enable File Version History Backup** off (stops new snapshots and version-pruning entries while keeping normal session tracking and Trash cleanup intact), or adjust the retention count (`1–50`) and max file size (`MB`).
4. **Clear provenance in Cleanup History**: Every action in **Cleanup History & Undo** displays a clear source badge (**AI Delete**, **Manual**, or the exact rule such as **Rule: Version Cap Exceeded** / **Rule: Auto-Trash Deleted Chat**), with filters by app and source.

### Build from Source

```bash
npm install
npm run build
bash scripts/build-release.sh   # Builds the native SwiftUI app & release/AI-Session-Manager-macOS.zip
npm test
npm --prefix packages/dsh-bridge-plugin test
```

### Privacy & Safety

- **100% local, zero telemetry**: All metadata stays in `~/Library/Application Support/ai-session-manager/`.
- **Safe by default**: Pre-existing historical chats are never auto-deleted on first run; active/running chats are never touched; if an AI app updates its storage format, that app's cleanup pauses automatically and alerts you.

## License

[MIT](./LICENSE)

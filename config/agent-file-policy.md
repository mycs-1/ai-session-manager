## AI Session & File Lifecycle Policy / AI 会话文件归属规范

- **Intermediate & Temporary Files / 中间与临时文件**：将草稿、临时脚本、中间分析产物、调试日志和 scratch 文件写入当前会话专属目录（`<project>/.ai-sessions/active/<tool>/<session-id>/` 或全局兜底 `~/AI-Sessions/active/<tool>/<session-id>/`，以当前会话注入路径或 `.session-meta.json` 为准）。Write drafts, scratch scripts, temporary outputs, and intermediate artifacts into the current session's dedicated workspace directory.
- **Formal Deliverables / 正式交付物**：正式代码变更、最终文档、报告及用户指定路径的成品文件必须写入项目正常目录（如 `src/`、`docs/`、`deliverables/` 或用户指定位置），不得仅留在 `.ai-sessions/` 中。Place formal deliverables, production code, and user-requested outputs in standard project directories, never solely inside `.ai-sessions/`.
- **Protected & Shared Files / 受保护与共享文件**：用户明确要求编辑或构建项目时，直接在项目原目录修改正式源码、测试与交付物；仅中间草稿和临时分析文件放入会话专属目录。未经明确授权，不得删除或覆盖受保护或共享的文件。Edit explicitly requested project sources and build outputs in place; do not overwrite unrelated shared files.
- **Cross-Session References / 跨会话引用**：读取或复用其他会话专属目录内的文件时，尊重跨会话引用关系，切勿直接移动或删除其他会话的工作文件；需长期保留时应复制到项目正式目录或通过 `ai-sm protect` 标记保护。Respect cross-session file references; promote reusable artifacts to formal project paths or mark them protected with `ai-sm protect`.

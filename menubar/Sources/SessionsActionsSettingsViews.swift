import SwiftUI

// MARK: - Tab 3: 全部对话

struct SessionsView: View {
    @ObservedObject var store: AppStore

    private var adoptCount: Int {
        store.sessions.filter {
            $0.isLegacyUnmanaged && !$0.isTrashed &&
                (store.sessionToolFilter == .all || $0.tool == store.sessionToolFilter.rawValue)
        }.count
    }

    private var filteredSessions: [SessionItem] { store.filteredSessions }

    private var selectedSession: SessionItem? {
        if let id = store.selectedSessionId, let found = filteredSessions.first(where: { $0.id == id }) {
            return found
        }
        return filteredSessions.first
    }

    var body: some View {
        VStack(spacing: 0) {
            // Top filter bar
            HStack(spacing: 12) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(Theme.textSecondary)
                    TextField("搜索对话标题或路径", text: $store.sessionSearchText)
                        .textFieldStyle(.plain)
                    if !store.sessionSearchText.isEmpty {
                        Button {
                            store.sessionSearchText = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(Theme.textSecondary)
                        }
                        .buttonStyle(MuseGhostIconButtonStyle())
                        .accessibilityLabel("清除搜索")
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: Theme.control)
                        .fill(Theme.bgPanel)
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.control)
                                .strokeBorder(Theme.borderSubtle, lineWidth: 1)
                        )
                )

                Picker("软件", selection: $store.sessionToolFilter) {
                    ForEach(ToolFilter.allCases) { f in
                        Text(f.allToolsTitle).tag(f)
                    }
                }
                .labelsHidden()
                .frame(width: 120)

                Picker("状态", selection: $store.sessionStatusFilter) {
                    ForEach(SessionStatusFilter.allCases.filter { $0 != .trashed }) { s in
                        Text(s.title).tag(s)
                    }
                }
                .labelsHidden()
                .frame(width: 136)

                Button {
                    Task { await store.loadSessions() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(store.isLoadingSessions)
                .help("刷新对话列表")

                if adoptCount > 0 || store.isAdoptingAll {
                    Button { store.showAdoptAllConfirm = true } label: {
                        HStack {
                            if store.isAdoptingAll {
                                ProgressView().controlSize(.small)
                                Text("正在纳入…")
                            } else {
                                Text(store.sessionToolFilter == .all ? "全部纳入自动清理 (\(adoptCount))" : "将 \(store.sessionToolFilter.allToolsTitle) 全部纳入 (\(adoptCount))")
                            }
                        }
                    }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(store.isAdoptingAll)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            .alert("确认将 \(adoptCount) 个旧对话纳入自动清理？", isPresented: $store.showAdoptAllConfirm) {
                Button("取消", role: .cancel) {}
                Button("确认全部纳入") {
                    let filter = store.sessionToolFilter
                    Task { await store.adoptAllSessions(toolFilter: filter) }
                }
            } message: {
                Text("不会立刻删除或移动任何现有文件，也不会批量创建空文件夹。开启后，只有在你今后继续使用、归档或删除这些对话时才会自动同步管理。")
            }

            HStack {
                Text("共 \(filteredSessions.count) 个对话 · 约 \(Formatters.formatBytes(store.filteredSessionsTotalBytes))")
                    .font(.caption).monospacedDigit()
                Spacer()
                Picker("排序", selection: $store.sessionSortOrder) {
                    ForEach(SessionSortOrder.allCases) { Text($0.rawValue).tag($0) }
                }.labelsHidden().fixedSize()
            }.padding(.horizontal, 16).padding(.bottom, 8)

            if let feedback = store.sessionFeedback {
                FeedbackBanner(message: feedback) {
                    store.sessionFeedback = nil
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }

            Divider().overlay(Theme.borderSubtle)

            if store.isLoadingSessions && store.sessions.isEmpty {
                ProgressView("正在读取对话列表…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filteredSessions.isEmpty {
                VStack(spacing: 8) {
                    if !store.sessionSearchText.isEmpty || store.sessionToolFilter != .all || store.sessionStatusFilter != .all {
                        Button("重置筛选") {
                            store.sessionSearchText = ""
                            store.sessionToolFilter = .all
                            store.sessionStatusFilter = .all
                        }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                    Text("没有匹配的对话记录")
                        .font(.headline)
                        .foregroundStyle(Theme.textSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(spacing: 0) {
                    ScrollView {
                        LazyVStack(spacing: 4) {
                            ForEach(filteredSessions) { session in
                                Button { store.selectedSessionId = session.id } label: {
                                    SessionListRow(
                                    session: session,
                                    isSelected: selectedSession?.id == session.id
                                )
                                }.buttonStyle(.plain)
                            }
                        }.padding(8)
                    }
                    .frame(width: 304)
                    .background(Theme.bgPrimary)

                    Divider().overlay(Theme.borderSubtle)

                    if let current = selectedSession {
                        SessionDetailPane(store: store, session: current)
                            .id(current.id).background(Theme.bgPanel)
                    } else {
                        Text("请选择左侧对话查看详情")
                            .foregroundStyle(Theme.textSecondary)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
        }
    }
}

private extension SessionItem {
    var statusColor: Color {
        if isTrashed { return hasRestorableTrash ? Theme.statusOffline : Theme.textSecondary }
        if isLegacyUnmanaged { return Theme.statusInactive }
        switch lifecycleState {
        case "active": return Theme.statusOnline
        case "archived": return Theme.textSecondary
        case "pending_delete": return Theme.statusWarning
        default: return Theme.statusOnline
        }
    }
}

private struct SessionListRow: View {
    let session: SessionItem
    let isSelected: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(session.displayTitle).font(.callout.weight(.medium)).lineLimit(1)
                Spacer(minLength: 4)
                Text(Formatters.formatBytes(session.diskSizeBytes)).monospacedDigit()
                    .font(.caption.weight(session.diskSizeBytes > 50_000_000 ? .medium : .regular))
                    .foregroundStyle(session.diskSizeBytes > 50_000_000 ? Theme.textPrimary : Theme.textSecondary)
            }

            HStack(spacing: 8) {
                InlineTag(text: Formatters.toolDisplayName(session.tool), tint: Theme.textSecondary)
                InlineTag(text: session.statusLabel, tint: session.statusColor)
                Spacer(minLength: 4)
                Text(Formatters.formatTimestamp(session.lastSeenAt))
                    .font(.caption2)
                    .foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .modifier(MuseRowBackground(selected: isSelected))
    }
}

private struct SessionDetailPane: View {
    @ObservedObject var store: AppStore
    let session: SessionItem

    private func folderRow(_ label: String, path: String) -> some View {
        HStack(spacing: 8) {
            Text("\(label)：\(Formatters.abbreviateHomePath(path))")
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .help(path)
            Button("在访达中显示") { store.openInFinder(path, tab: .sessions) }
                .buttonStyle(MuseGhostIconButtonStyle())
        }
        .font(.caption)
    }

    private var files: [TrackedFileItem] {
        store.filesBySessionKey[session.id] ?? []
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(session.displayTitle)
                        .font(.headline)
                        .lineLimit(2)

                    HStack(spacing: 8) {
                        InlineTag(text: Formatters.toolDisplayName(session.tool), tint: Theme.textSecondary)
                        InlineTag(text: session.statusLabel, tint: session.statusColor)
                        Text("最近活跃：\(Formatters.formatTimestamp(session.lastSeenAt, includeYear: true))")
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }

                    Text("占用空间：\(Formatters.formatBytes(session.diskSizeBytes))（软件记录 \(Formatters.formatBytes(session.toolDataBytes)) · 临时文件 \(Formatters.formatBytes(session.workspaceBytes))）")
                        .font(.caption).monospacedDigit()
                    if let path = session.temporaryFolderPath {
                        folderRow("临时目录", path: path)
                    }
                    if let path = session.projectRoot, !path.isEmpty {
                        folderRow("项目目录（受保护，不会自动删除）", path: path)
                    }
                }

                if session.isLegacyUnmanaged {
                    Button("纳入自动清理") {
                        Task { await store.adoptSession(session) }
                    }
                    .buttonStyle(MusePrimaryButtonStyle())
                }
            }
            .padding(20)

            Divider().overlay(Theme.borderSubtle)

            HStack {
                Text("关联文件")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if store.loadingFilesKeys.contains(session.id) {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            Divider().overlay(Theme.borderSubtle)

            if files.isEmpty && !store.loadingFilesKeys.contains(session.id) {
                VStack(spacing: 8) {
                    Text("此对话暂无追踪中的临时文件")
                        .font(.callout)
                        .foregroundStyle(Theme.textSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(files) { file in
                            TrackedFileRow(
                                store: store,
                                session: session,
                                file: file,
                                isExpanded: store.expandedFileIds.contains(file.id),
                                onToggleExpand: {
                                    if store.expandedFileIds.contains(file.id) {
                                        store.expandedFileIds.remove(file.id)
                                    } else {
                                        store.expandedFileIds.insert(file.id)
                                        Task { await store.loadVersions(for: file.id) }
                                    }
                                },
                                onRequestRestoreVersion: { version in
                                    store.versionPendingRestore = PendingVersionRestore(version: version, fileName: file.relPath)
                                }
                            )
                            Divider().overlay(Theme.borderSubtle)
                        }
                    }
                }
            }
        }
        .task(id: session.id) {
            await store.loadFiles(for: session)
        }
        .alert(
            "恢复到第 \(store.versionPendingRestore?.version.versionNo ?? 0) 版？",
            isPresented: Binding(
                get: { store.versionPendingRestore != nil },
                set: { if !$0 { store.versionPendingRestore = nil } }
            )
        ) {
            Button("取消", role: .cancel) {
                store.versionPendingRestore = nil
            }
            Button("确认恢复") {
                if let pending = store.versionPendingRestore {
                    store.versionPendingRestore = nil
                    Task {
                        await store.restoreFileVersion(pending.version, fileName: pending.fileName, session: session)
                    }
                }
            }
        } message: {
            Text("将把「\(store.versionPendingRestore?.fileName ?? "")」还原为该历史版本内容。")
        }
    }
}

private struct TrackedFileRow: View {
    @ObservedObject var store: AppStore
    let session: SessionItem
    let file: TrackedFileItem
    let isExpanded: Bool
    let onToggleExpand: () -> Void
    let onRequestRestoreVersion: (FileVersionItem) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Image(systemName: "doc")
                    .foregroundStyle(Theme.textSecondary)

                VStack(alignment: .leading, spacing: 2) {
                    Text(file.relPath)
                        .font(.callout.weight(.medium))
                        .lineLimit(1)
                    HStack(spacing: 8) {
                        Text(Formatters.formatBytes(file.sizeBytes))
                        Text("·")
                        Text(Formatters.fileStatusLabel(file.status))
                    }
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
                }

                Spacer()

                Toggle(
                    "保护防删",
                    isOn: Binding(
                        get: { file.protected },
                        set: { _ in
                            Task { await store.toggleFileProtection(file, for: session) }
                        }
                    )
                )
                .toggleStyle(.switch)
                .controlSize(.small)

                Button {
                    onToggleExpand()
                } label: {
                    HStack(spacing: 4) {
                        Text("历史版本")
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2)
                    }
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .controlSize(.small)

                Button {
                    store.openInFinder(file.absPath, tab: .sessions)
                } label: {
                    Image(systemName: "folder")
                        .font(.caption)
                }
                .buttonStyle(MuseGhostIconButtonStyle())
                .controlSize(.small)
                .help("在访达中显示")
                .accessibilityLabel("在访达中显示")
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    if store.loadingVersionFileIds.contains(file.id) {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在读取历史版本…")
                                .font(.caption)
                                .foregroundStyle(Theme.textSecondary)
                        }
                    } else {
                        let available = (store.versionsByFileId[file.id] ?? [])
                            .filter(\.isAvailable)
                            .sorted { $0.versionNo > $1.versionNo }
                            .prefix(3)
                        if available.isEmpty {
                            Text("暂无可恢复的历史版本")
                                .font(.caption)
                                .foregroundStyle(Theme.textSecondary)
                        } else {
                            ForEach(Array(available)) { ver in
                                HStack(spacing: 12) {
                                    Text("第 \(ver.versionNo) 版")
                                        .font(.caption.weight(.medium))
                                    Text(Formatters.formatTimestamp(ver.createdAt, includeYear: true))
                                        .font(.caption)
                                        .foregroundStyle(Theme.textSecondary)
                                    Text(Formatters.formatBytes(ver.sizeBytes))
                                        .font(.caption)
                                        .foregroundStyle(Theme.textSecondary)
                                    Spacer()
                                    Button("恢复到此版本") {
                                        onRequestRestoreVersion(ver)
                                    }
                                    .buttonStyle(MuseSecondaryButtonStyle())
                                    .controlSize(.mini)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                }
                .padding(.leading, 24)
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}

// MARK: - Tab 4: 清理记录与撤回

struct ActionsView: View {
    @ObservedObject var store: AppStore


    private var filteredActions: [CleanupActionItem] {
        store.actions.filter {
            (store.actionToolFilter == .all || $0.tool.lowercased() == store.actionToolFilter.rawValue) &&
            store.actionSourceFilter.matches($0.triggerSource)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Text("清理记录与撤回")
                    .font(.title3.weight(.semibold))

                Spacer()

                Picker("来源筛选", selection: $store.actionSourceFilter) {
                    ForEach(ActionSourceFilter.allCases) { Text($0.rawValue).tag($0) }
                }.labelsHidden().fixedSize()

                MuseSegmentedControl(label: "软件筛选", options: ToolFilter.allCases, selection: $store.actionToolFilter, title: \.allToolsTitle)

                Button {
                    Task { await store.loadActions() }
                } label: {
                    HStack(spacing: 4) {
                        if store.isLoadingActions {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                        Text("刷新")
                    }
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(store.isLoadingActions)

                Button(store.isClearingActions ? "清除中…" : "清除记录") { store.confirmClear = true }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .help(store.actionSourceFilter == .all ? "清除当前软件的记录" : "选择全部来源后可清除记录")
                    .disabled(store.actionSourceFilter != .all || filteredActions.isEmpty || store.isLoadingActions || store.isClearingActions)
                    .alert("确认清除 \(filteredActions.count) 条清理记录？", isPresented: $store.confirmClear) {
                        Button("取消", role: .cancel) {}
                        Button("确认清除", role: .destructive) { Task { await store.clearActions() } }
                    } message: {
                        Text("仅清空此处展示的历史记录，不会删除电脑或废纸篓里的任何文件。清除后将无法在此处一键还原，仍可直接在系统废纸篓中放回原处。")
                    }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if let feedback = store.actionFeedback {
                FeedbackBanner(message: feedback) {
                    store.actionFeedback = nil
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }

            Divider().overlay(Theme.borderSubtle)

            if store.isLoadingActions && store.actions.isEmpty {
                ProgressView("正在读取清理记录…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filteredActions.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "clock")
                        .font(.system(size: 28))
                        .foregroundStyle(Theme.textSecondary)
                    let filtered = !store.actions.isEmpty
                    if filtered {
                        Button("查看全部记录") { store.actionToolFilter = .all; store.actionSourceFilter = .all }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                    Text(filtered ? "没有符合条件的记录" : "暂无清理记录")
                        .font(.headline)
                        .foregroundStyle(Theme.textSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    MuseSurface {
                        LazyVStack(spacing: 0) {
                        let records = filteredActions
                        ForEach(records) { action in
                            ActionHistoryRow(
                                store: store,
                                action: action,
                                isRestoring: store.restoringActionIds.contains(action.id)
                            ) {
                                Task { await store.restoreAction(action) }
                            }
                            if action.id != records.last?.id { Divider().overlay(Theme.borderSubtle) }
                        }
                        }
                    }.padding(20)
                }
            }
        }
    }
}

private struct ActionHistoryRow: View {
    let store: AppStore
    let action: CleanupActionItem
    let isRestoring: Bool
    let onRestore: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "clock.arrow.circlepath").frame(width: 32, height: 32).background(Theme.bgSidebar, in: Circle())
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(action.sessionTitle.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 } ?? String(action.sessionId.prefix(8)))
                        .font(.callout.weight(.medium)).lineLimit(1)
                    Text(action.sourceBadgeLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.textPrimary)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(action.triggerSource == .aiAgent ? Theme.statusWarning.opacity(0.12) :
                            action.triggerSource == .ruleAuto ? Theme.accentSubtle : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(action.triggerSource == .aiAgent ?
                            Theme.statusWarning.opacity(0.6) : Theme.borderSubtle))
                        .fixedSize()
                        .help(action.triggerSource == .ruleAuto ? "触发规则：\(action.ruleName ?? action.actionLabel)" : action.sourceBadgeLabel)
                    Text(action.actionLabel).font(.caption)
                    Text(Formatters.toolDisplayName(action.tool)).font(.caption)
                    Circle().fill(statusTint).frame(width: 6, height: 6)
                    Text(action.statusLabel).font(.caption)
                    Text(Formatters.formatTimestamp(action.createdAt, includeYear: true))
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                }

                Text(Formatters.abbreviateHomePath(action.displayPath))
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 12)

            if action.sourcePath != nil || action.targetPath != nil {
                Button {
                    let paths = [action.sourcePath, action.targetPath].compactMap { $0 }
                    store.openInFinder(paths.first(where: { FileManager.default.fileExists(atPath: $0) }) ?? paths.first ?? "", tab: .actions)
                } label: {
                    Image(systemName: "folder")
                        .font(.caption)
                }
                .buttonStyle(MuseGhostIconButtonStyle())
                .controlSize(.small)
                .help("在访达中显示")
                .accessibilityLabel("在访达中显示")
            }

            if action.canRestore {
                Button {
                    onRestore()
                } label: {
                    HStack(spacing: 4) {
                        if isRestoring {
                            ProgressView().controlSize(.small)
                        }
                        Text(isRestoring ? "还原中…" : "还原")
                    }
                }
                .buttonStyle(MusePrimaryButtonStyle())
                .controlSize(.small)
                .disabled(isRestoring)
            }
        }
        .padding(.vertical, 12)
    }

    private var statusTint: Color {
        switch action.status {
        case "completed", "ok": return Theme.statusOnline
        case "reverted": return Theme.textSecondary
        case "failed": return Theme.statusOffline
        default: return Theme.statusInactive
        }
    }

}

// MARK: - Tab 5: 偏好设置

struct SettingsView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("偏好设置")
                    .font(.title2.weight(.semibold))

                if let feedback = store.settingsFeedback {
                    FeedbackBanner(message: feedback) {
                        store.settingsFeedback = nil
                    }
                }

                if store.isLoadingConfig && store.config == nil {
                    ProgressView("正在读取设置…")
                        .padding(.vertical, 24)
                } else {
                    MuseSurface {
                        VStack(alignment: .leading, spacing: 16) {
                        Text("清理策略").font(.headline)
                        settingNumberRow(
                            title: "删除对话后等待多久再移入废纸篓",
                            unit: "秒",
                            value: $store.draftDeleteCooldownSec,
                            range: 0...3600,
                            step: 5
                        )

                        Divider().overlay(Theme.borderSubtle)

                        HStack {
                            Text("开启文件历史版本备份")
                                .font(.body)
                            Spacer()
                            Toggle("开启文件历史版本备份", isOn: $store.draftEnableHistoryVersions)
                                .toggleStyle(.switch)
                                .labelsHidden()
                        }

                        if store.draftEnableHistoryVersions {
                            Divider().overlay(Theme.borderSubtle)

                            settingNumberRow(
                                title: "同一个文件最多保留几个历史版本",
                                unit: "个",
                                value: $store.draftMaxHistoryVersions,
                                range: 1...50,
                                step: 1
                            )

                            Divider().overlay(Theme.borderSubtle)

                            settingNumberRow(
                                title: "超过多大的文件跳过历史备份",
                                unit: "MB",
                                value: $store.draftMaxVersionFileSizeMB,
                                range: 1...2048,
                                step: 10
                            )
                        }

                        Divider().overlay(Theme.borderSubtle)

                        HStack {
                            Text("删除 Codex 对话时自动清理无改动的临时代码副本")
                                .font(.body)
                            Spacer()
                            Toggle("自动清理无改动的临时代码副本", isOn: $store.draftAutoPruneCleanWorktrees)
                                .toggleStyle(.switch)
                                .labelsHidden()
                        }

                        }
                    }
                    MuseSurface {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("永久免删规则")
                                .font(.body.weight(.medium))

                            if store.draftProtectedRules.isEmpty {
                                Text("暂未设置永久免删规则")
                                    .font(.callout)
                                    .foregroundStyle(Theme.textSecondary)
                            } else {
                                VStack(spacing: 0) {
                                    ForEach(Array(store.draftProtectedRules.enumerated()), id: \.offset) { index, rule in
                                        HStack {
                                            Text(rule)
                                                .font(.system(.callout, design: .monospaced))
                                            Spacer()
                                            Button(role: .destructive) {
                                                store.draftProtectedRules.remove(at: index)
                                            } label: {
                                                Image(systemName: "minus.circle")
                                                    .foregroundStyle(Theme.textSecondary)
                                            }
                                            .buttonStyle(MuseGhostIconButtonStyle())
                                            .accessibilityLabel("移除此规则")
                                        }
                                        .padding(.vertical, 6)
                                        if index < store.draftProtectedRules.count - 1 {
                                            Divider().overlay(Theme.borderSubtle)
                                        }
                                    }
                                }
                            }

                            HStack(spacing: 8) {
                                TextField("输入路径规则，例如 deliverables/**", text: $store.draftNewRuleInput)
                                    .textFieldStyle(.roundedBorder)
                                    .onSubmit { store.addProtectedRuleDraft() }
                                Button("添加规则") {
                                    store.addProtectedRuleDraft()
                                }
                                .buttonStyle(MuseSecondaryButtonStyle())
                                .disabled(store.draftNewRuleInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                    }

                    HStack(spacing: 12) {
                        Spacer()
                        if store.isSettingsDirty {
                            Button("还原更改") {
                                store.draftNewRuleInput = ""
                                store.hydrateSettingsDraft()
                            }
                            .buttonStyle(MuseSecondaryButtonStyle())
                        }
                        Button {
                            Task {
                                await store.saveSettings(
                                    deleteCooldownSec: store.draftDeleteCooldownSec,
                                    maxHistoryVersions: store.historyLimitToSave,
                                    maxVersionFileSizeMB: store.draftMaxVersionFileSizeMB,
                                    autoPruneCleanWorktrees: store.draftAutoPruneCleanWorktrees
                                )
                            }
                        } label: {
                            HStack(spacing: 8) {
                                if store.isSavingConfig {
                                    ProgressView().controlSize(.small)
                                }
                                Text(store.isSavingConfig ? "保存中…" : "保存设置")
                            }
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(!store.isConnected || store.isSavingConfig || (!store.isSettingsDirty && store.didHydrateSettings))
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 660, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder
    private func settingNumberRow(
        title: String,
        unit: String,
        value: Binding<Int>,
        range: ClosedRange<Int>,
        step: Int
    ) -> some View {
        HStack(spacing: 12) {
            Text(title)
                .font(.body)
            Spacer()
            TextField(title, value: value, format: .number)
                .textFieldStyle(.plain)
                .padding(8)
                .background(Theme.bgPanel, in: RoundedRectangle(cornerRadius: Theme.control))
                .overlay { RoundedRectangle(cornerRadius: Theme.control).strokeBorder(Theme.borderSubtle) }
                .multilineTextAlignment(.trailing)
                .frame(width: 76)
            Stepper(title, value: value, in: range, step: step)
                .labelsHidden()
            Text(unit)
                .font(.callout)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 28, alignment: .leading)
        }
    }
}

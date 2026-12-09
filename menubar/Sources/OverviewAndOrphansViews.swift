import SwiftUI

// MARK: - Tab 1: 总览

struct OverviewView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                // Top concise control bar
                HStack(spacing: 16) {
                    Text("总览")
                        .font(.title2.weight(.semibold))

                    Spacer()

                    MuseSegmentedControl(label: "清理模式", options: RunMode.allCases, selection: modeBinding) {
                        switch $0 {
                        case .enforce: return "自动清理"
                        case .dryRun: return "只检查"
                        case .paused: return "暂停"
                        }
                    }
                    .disabled(!store.isConnected)

                    Button {
                        Task { await store.scanNow() }
                    } label: {
                        HStack(spacing: 8) {
                            if store.isScanning {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "arrow.clockwise")
                            }
                            Text(store.isScanning ? "扫描中…" : "立即扫描")
                        }
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .disabled(!store.isConnected || store.isScanning)
                }

                if !store.isConnected {
                    HStack(spacing: 12) {
                        Image(systemName: "bolt.slash.circle.fill")
                            .foregroundStyle(Theme.textSecondary)
                        Text("后台服务未启动，暂时无法同步状态。")
                            .font(.callout)
                        Spacer()
                        Button(store.isBootstrapping ? "正在准备…" : "一键初始化并自动扫描") {
                            Task { await store.bootstrapLocalService() }
                        }.buttonStyle(MusePrimaryButtonStyle()).disabled(store.isBootstrapping)
                        Button("重试连接") {
                            Task { await store.refreshStatus() }
                        }
                        .buttonStyle(MuseSecondaryButtonStyle())
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 12)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(Theme.bgHover)
                    )
                }

                if let feedback = store.overviewFeedback {
                    FeedbackBanner(message: feedback) {
                        store.overviewFeedback = nil
                    }
                }

                let tools = store.status?.sortedTools ?? []
                MuseSurface {
                    HStack(spacing: 0) {
                        metric("追踪中的对话", tools.reduce(0) { $0 + $1.managedCount }) { showSessions(status: .managed) }
                        Divider().overlay(Theme.borderSubtle)
                        metric("已删残留可清理", store.effectiveOrphanCount) { store.selectedTab = .orphans }
                        Divider().overlay(Theme.borderSubtle)
                        metric("受保护的旧对话", tools.reduce(0) { $0 + $1.legacyCount }) { showSessions(status: .legacy) }
                    }.fixedSize(horizontal: false, vertical: true)
                }
                if store.effectiveOrphanCount > 0 {
                    HStack {
                        Text(orphanAlertText).font(.callout)
                        Spacer()
                        Button("前往清理") { store.selectedTab = .orphans }.buttonStyle(MusePrimaryButtonStyle())
                    }
                }

                MuseSurface {
                VStack(alignment: .leading, spacing: 0) {
                    Text("软件监控状态")
                        .font(.headline)
                        .padding(.bottom, 12)


                    if tools.isEmpty {
                        Text(store.isConnected ? "暂无可显示的软件状态" : "连接后台服务后将在此显示各软件状态")
                            .font(.callout)
                            .foregroundStyle(Theme.textSecondary)
                            .padding(.vertical, 16)
                    } else {
                        ForEach(Array(tools.enumerated()), id: \.element.id) { index, tool in
                            ToolStatusRow(tool: tool, onOpen: { showSessions(tool: ToolFilter(rawValue: tool.tool) ?? .all) }) {
                                store.toolPendingRecovery = tool
                            }
                            if index < tools.count - 1 {
                                Divider().overlay(Theme.borderSubtle)
                            }
                        }
                    }
                }
            }
            }
            .padding(24)
        }
        .alert(
            "确认恢复 \(store.toolPendingRecovery?.displayName ?? "") 的自动清理？",
            isPresented: Binding(
                get: { store.toolPendingRecovery != nil },
                set: { if !$0 { store.toolPendingRecovery = nil } }
            )
        ) {
            Button("取消", role: .cancel) {
                store.toolPendingRecovery = nil
            }
            Button("确认并恢复") {
                if let tool = store.toolPendingRecovery {
                    store.toolPendingRecovery = nil
                    Task { await store.resetProtectionPause(for: tool) }
                }
            }
        } message: {
            Text("检测到该软件近期有更新，已自动暂停清理以防误删。确认恢复后将重新开启自动追踪与清理。")
        }
    }

    private func showSessions(tool: ToolFilter = .all, status: SessionStatusFilter = .all) {
        store.sessionSearchText = ""
        store.sessionToolFilter = tool
        store.sessionStatusFilter = status
        store.selectedTab = .sessions
    }

    private func metric(_ label: String, _ value: Int, action: @escaping () -> Void) -> some View {
        Button(action: action) {
        VStack(alignment: .leading, spacing: 4) {
            Text(store.isConnected ? String(value) : "—").font(.system(size: 32, weight: .semibold)).monospacedDigit()
            Text(label).font(.callout).foregroundStyle(Theme.textSecondary)
        }.padding(.horizontal, 12).frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    private var modeBinding: Binding<RunMode> {
        Binding(
            get: { store.activeMode ?? .dryRun },
            set: { next in
                guard next != store.activeMode else { return }
                Task { await store.switchMode(next) }
            }
        )
    }

    private var orphanAlertText: String {
        let count = store.effectiveOrphanCount
        let bytes = store.effectiveOrphanBytes
        if bytes > 0 {
            return "发现 \(count) 个已不在软件中的旧对话残留（共 \(Formatters.formatBytes(bytes))）"
        }
        return "发现 \(count) 个已不在软件中的旧对话残留"
    }
}

private struct ToolStatusRow: View {
    let tool: ToolStatus
    let onOpen: () -> Void
    let onRecover: () -> Void

    var body: some View {
        HStack {
            Button(action: onOpen) {
        HStack(spacing: 12) {
            Image(systemName: tool.tool == "codex" ? "chevron.left.forwardslash.chevron.right" : tool.tool == "dsh" ? "terminal" : "sparkle")
                .frame(width: 32, height: 32).background(Theme.bgSidebar, in: Circle())

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(tool.displayName)
                        .font(.body.weight(.medium))
                    if let version = tool.version, !version.isEmpty {
                        Text(version)
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
                if tool.installed { Text(tool.countsSummary).font(.caption).foregroundStyle(Theme.textSecondary) }
            }

            Spacer()

            Circle().fill(dotColor).frame(width: 8, height: 8)
            if tool.installed && tool.circuitOpen {
                Text("已暂停保护").font(.callout)
            } else if tool.installed {
                Text("正常")
                    .font(.callout)
                    .foregroundStyle(Theme.statusOnline)
            } else {
                Text("未安装")
                    .font(.callout)
                    .foregroundStyle(Theme.textSecondary)
            }
        }.contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!tool.installed)
            if tool.installed && tool.circuitOpen {
                Button("确认并恢复", action: onRecover).buttonStyle(MuseSecondaryButtonStyle())
            }
        }
        .modifier(MuseRowBackground(selected: false))
        .padding(.vertical, 12)
    }

    private var dotColor: Color {
        if !tool.installed { return Theme.statusInactive }
        if tool.circuitOpen { return Theme.statusWarning }
        return Theme.statusOnline
    }
}

// MARK: - Tab 2: 已删对话清理

struct OrphansView: View {
    @ObservedObject var store: AppStore

    static func confirmationText(_ summary: (conversationCount: Int, fileCount: Int, totalBytes: Int64, selections: [TrashLegacySelection])) -> String {
        "即将把已选的 \(summary.conversationCount) 个对话（共 \(summary.fileCount) 个残留项，约 \(Formatters.formatBytes(summary.totalBytes))）移入系统废纸篓，未勾选的对话不会被改动。随时可在「清理记录与撤回」中一键恢复。"
    }

    private var selectedItem: LegacyOrphanItem? {
        let visible = store.filteredOrphans
        if let id = store.selectedOrphanId, let found = visible.first(where: { $0.id == id }) {
            return found
        }
        return visible.first
    }

    var body: some View {
        VStack(spacing: 0) {
            let summary = store.visibleSelectedOrphanSummary
            VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                MuseSegmentedControl(label: "软件筛选", options: ToolFilter.allCases, selection: $store.orphanToolFilter, title: \.title)
                .onChange(of: store.orphanToolFilter) { _, _ in
                    store.ensureValidOrphanSelection()
                }

                Button {
                    Task { await store.loadOrphans(refresh: true) }
                } label: {
                    HStack(spacing: 8) {
                        if store.isLoadingOrphans {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                        }
                        Text(store.isLoadingOrphans ? "比对中…" : "重新比对")
                    }
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(store.isLoadingOrphans || store.isTrashingOrphans)

                Spacer()

                Button(role: .destructive) {
                    store.showTrashConfirm = true
                } label: {
                    HStack(spacing: 8) {
                        if store.isTrashingOrphans {
                            ProgressView().controlSize(.small)
                        }
                        Text(store.isTrashingOrphans ? "正在移入…" : "移入废纸篓")
                    }
                }
                .buttonStyle(MuseDestructiveButtonStyle())
                .disabled(summary.fileCount == 0 || store.isTrashingOrphans || store.isLoadingOrphans)
            }
                    Text("已选 \(summary.conversationCount) 个对话 · \(summary.fileCount) 项 · 约 \(Formatters.formatBytes(summary.totalBytes))")
                        .monospacedDigit()
                        .font(.callout)
                        .foregroundStyle(Theme.textSecondary)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if let feedback = store.orphanFeedback {
                FeedbackBanner(message: feedback) {
                    store.orphanFeedback = nil
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }

            Divider().overlay(Theme.borderSubtle)

            // Main split content
            if store.isLoadingOrphans && store.orphanScan == nil {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("正在比对三款软件中的对话列表…")
                        .font(.callout)
                        .foregroundStyle(Theme.textSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.filteredOrphans.isEmpty {
                VStack(spacing: 12) {
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 32))
                        .foregroundStyle(Theme.statusOnline)
                    Text("没有发现已删对话的残留文件")
                        .font(.headline)
                    Button("重新比对") {
                        Task { await store.loadOrphans(refresh: true) }
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(spacing: 0) {
                    // Left: orphan conversations list
                    VStack(spacing: 0) {
                        HStack {
                            Toggle("全选", isOn: Binding(
                                get: { store.areAllVisibleOrphansChecked },
                                set: { _ in store.toggleSelectAllVisibleOrphans() }
                            )).toggleStyle(.checkbox)
                            Spacer()
                            Text("已选 \(store.visibleSelectedOrphanSummary.conversationCount) / \(store.filteredOrphans.count) 个对话")
                                .font(.caption).foregroundStyle(Theme.textSecondary)
                        }.padding(12)
                        Divider().overlay(Theme.borderSubtle)
                        ScrollView {
                            LazyVStack(spacing: 4) {
                                ForEach(store.filteredOrphans) { item in
                                    HStack(spacing: 4) {
                                        Toggle("选择\(item.displayTitle)", isOn: Binding(
                                            get: { store.isOrphanConversationChecked(item) },
                                            set: { _ in store.toggleOrphanConversation(item) }
                                        )).toggleStyle(.checkbox).labelsHidden()
                                        Button { store.selectedOrphanId = item.id } label: {
                                            OrphanConversationRow(item: item, isSelected: selectedItem?.id == item.id,
                                                                  selectedCount: store.selectedCount(for: item))
                                        }.buttonStyle(.plain)
                                    }
                                }
                            }.padding(8)
                        }
                    }
                    .frame(width: 304)
                    .background(Theme.bgPrimary)

                    Divider().overlay(Theme.borderSubtle)

                    // Right: detail list of residual files
                    if let current = selectedItem {
                        OrphanDetailPane(store: store, item: current).background(Theme.bgPanel)
                    } else {
                        Text("请选择左侧对话查看残留文件")
                            .foregroundStyle(Theme.textSecondary)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
        }
        .alert("确认将所选残留移入废纸篓？", isPresented: $store.showTrashConfirm) {
            Button("取消", role: .cancel) {}
            Button("移入废纸篓", role: .destructive) {
                Task { await store.trashSelectedOrphans() }
            }
        } message: {
            let summary = store.visibleSelectedOrphanSummary
            Text(Self.confirmationText(summary))
        }
    }
}

private struct OrphanConversationRow: View {
    let item: LegacyOrphanItem
    let isSelected: Bool
    let selectedCount: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(item.displayTitle)
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(Formatters.formatBytes(item.totalSizeBytes))
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }

            HStack(spacing: 8) {
                Text(Formatters.toolDisplayName(item.tool))
                Text(selectedCount > 0 ? "已选 \(selectedCount)/\(item.files.count) 项" : "· \(item.files.count) 项")
                Spacer()
                Circle().fill(item.mediumConfidenceCount > 0 ? Theme.statusWarning : Theme.statusOnline).frame(width: 6, height: 6)
                Text(Formatters.formatTimestamp(item.lastModifiedAt))
            }
            .font(.caption)
            .foregroundStyle(Theme.textSecondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
        .modifier(MuseRowBackground(selected: isSelected))
    }
}

private struct OrphanDetailPane: View {
    @ObservedObject var store: AppStore
    let item: LegacyOrphanItem

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(item.displayTitle)
                        .font(.headline)
                        .lineLimit(2)

                    HStack(spacing: 8) {
                        InlineTag(text: Formatters.toolDisplayName(item.tool), tint: Theme.textSecondary)
                        Text("最后修改：\(Formatters.formatTimestamp(item.lastModifiedAt, includeYear: true))")
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                        Text("共 \(Formatters.formatBytes(item.totalSizeBytes))")
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }

                    if let root = item.projectRoot, !root.isEmpty {
                        HStack(spacing: 8) {
                            Text("所在目录：\(Formatters.abbreviateHomePath(root))")
                                .font(.caption)
                                .foregroundStyle(Theme.textSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Button("在访达中显示") {
                                store.openInFinder(root, tab: .orphans)
                            }
                            .buttonStyle(MuseGhostIconButtonStyle())
                            .font(.caption)
                        }
                    }
                }

                HStack(spacing: 8) {
                    Button("只选确认项") {
                        store.selectFiles(for: item, mode: .highOnly)
                    }
                    Button("全选") {
                        store.selectFiles(for: item, mode: .all)
                    }
                    Button("全不选") {
                        store.selectFiles(for: item, mode: .none)
                    }
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .controlSize(.small)
            }
            .padding(20)

            Divider().overlay(Theme.borderSubtle)

            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(item.files) { file in
                        OrphanFileRow(
                            store: store,
                            file: file,
                            isChecked: Binding(
                                get: { store.isOrphanFileSelected(item: item, file: file) },
                                set: { _ in store.toggleOrphanFile(item: item, file: file) }
                            )
                        )
                        Divider().overlay(Theme.borderSubtle)
                    }
                }
            }
        }
    }
}

private struct OrphanFileRow: View {
    let store: AppStore
    let file: LegacyOrphanFile
    @Binding var isChecked: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Toggle(isOn: $isChecked) {
                HStack(alignment: .top, spacing: 12) {
            Image(systemName: file.isDirectory ? "folder.fill" : "doc")
                .foregroundStyle(file.isDirectory ? Theme.textPrimary : Theme.textSecondary)
                .frame(width: 16)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(file.displayName)
                        .font(.callout.weight(.medium))
                        .lineLimit(1)
                    InlineTag(
                        text: file.confidence.label,
                        tint: file.confidence == .high ? Theme.statusOnline : Theme.statusWarning
                    )
                }

                Text(file.reasonZh)
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)

                Text(Formatters.abbreviateHomePath(file.path))
                    .font(.caption2)
                    .foregroundStyle(Theme.textPlaceholder)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 8)


                Text(Formatters.formatBytes(file.sizeBytes)).monospacedDigit()
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)

                }.contentShape(Rectangle())
            }.toggleStyle(.checkbox)
            Button {
                    store.openInFinder(file.path, tab: .orphans)
                } label: {
                    Image(systemName: "folder")
                        .font(.caption)
                }
                .buttonStyle(MuseGhostIconButtonStyle())
                .controlSize(.small)
                .help("在访达中显示")
                .accessibilityLabel("在访达中显示")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .modifier(MuseRowBackground(selected: false))
    }
}

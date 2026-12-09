import AppKit
import Foundation
import SwiftUI

struct BannerMessage: Equatable {
    let text: String
    let isError: Bool
}

@MainActor
final class AppStore: ObservableObject {
    let ipcClient: IPCClient
    private let ipcQueue = DispatchQueue(
        label: "com.aisessionmanager.menubar.ipc",
        qos: .userInitiated,
        attributes: .concurrent
    )

    // Navigation & global status
    @Published var selectedTab: SidebarTab = .overview
    @Published var status: DaemonStatus?
    @Published var pendingMode: RunMode?
    @Published var isScanning = false
    @Published var overviewFeedback: BannerMessage?
    @Published var toolPendingRecovery: ToolStatus?

    // Orphans tab
    @Published var orphanScan: LegacyOrphanScanResult?
    @Published var orphanToolFilter: ToolFilter = .all
    @Published var selectedOrphanId: String?
    @Published var selectedOrphanKeys: Set<OrphanSelectionKey> = []
    @Published var isLoadingOrphans = false
    @Published var isTrashingOrphans = false
    @Published var showTrashConfirm = false
    @Published var orphanFeedback: BannerMessage?

    // Sessions tab
    @Published var sessions: [SessionItem] = [] { didSet { rebuildSessionList() } }
    @Published var sessionToolFilter: ToolFilter = .all { didSet { rebuildSessionList() } }
    @Published var sessionStatusFilter: SessionStatusFilter = .all {
        didSet {
            if sessionStatusFilter == .trashed { sessionStatusFilter = .all }
            rebuildSessionList()
        }
    }
    @Published var sessionSearchText = "" { didSet { rebuildSessionList() } }
    @Published var sessionSortOrder: SessionSortOrder = .recent { didSet { rebuildSessionList() } }
    private(set) var filteredSessions: [SessionItem] = []
    private(set) var filteredSessionsTotalBytes: Int64 = 0
    private func rebuildSessionList() {
        let query = sessionSearchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        filteredSessions = sessions.filter { session in
            guard !session.isTrashed else { return false }
            if sessionToolFilter != .all && session.tool.lowercased() != sessionToolFilter.rawValue {
                return false
            }
            if !sessionStatusFilter.matches(session) {
                return false
            }
            if !query.isEmpty {
                let hay = [
                    session.title ?? "",
                    session.sessionId,
                    session.workspacePath ?? "",
                    session.projectRoot ?? "",
                ].joined(separator: " ").lowercased()
                if !hay.contains(query) { return false }
            }
            return true
        }.sorted {
            if sessionSortOrder == .size && $0.diskSizeBytes != $1.diskSizeBytes { return $0.diskSizeBytes > $1.diskSizeBytes }
            return $0.lastSeenAt != $1.lastSeenAt ? $0.lastSeenAt > $1.lastSeenAt : $0.id < $1.id
        }
        if !filteredSessions.contains(where: { $0.id == selectedSessionId }) {
            selectedSessionId = filteredSessions.first?.id
        }
        filteredSessionsTotalBytes = filteredSessions.reduce(0) { $0 + $1.diskSizeBytes }
    }
    @Published var selectedSessionId: String?
    @Published var expandedFileIds: Set<Int> = []
    @Published var versionPendingRestore: PendingVersionRestore?
    @Published var isLoadingSessions = false
    @Published var filesBySessionKey: [String: [TrackedFileItem]] = [:]
    @Published var loadingFilesKeys: Set<String> = []
    @Published var versionsByFileId: [Int: [FileVersionItem]] = [:]
    @Published var loadingVersionFileIds: Set<Int> = []
    @Published var sessionFeedback: BannerMessage?

    // Actions tab
    @Published var actions: [CleanupActionItem] = []
    @Published var actionSourceFilter: ActionSourceFilter = .all
    @Published var actionToolFilter: ToolFilter = .all
    @Published var confirmClear = false
    @Published var isLoadingActions = false
    @Published var restoringActionIds: Set<Int> = []
    @Published var actionFeedback: BannerMessage?

    // Settings tab
    @Published var config: AppGlobalConfig?
    @Published var draftDeleteCooldownSec = 15
    @Published var draftEnableHistoryVersions = true
    @Published var draftMaxHistoryVersions = 3
    var historyLimitToSave: Int { draftEnableHistoryVersions ? draftMaxHistoryVersions : 0 }
    @Published var draftMaxVersionFileSizeMB = 50
    @Published var draftProtectedRules: [String] = []
    @Published var draftNewRuleInput = ""
    @Published var draftAutoPruneCleanWorktrees = false
    @Published var didHydrateSettings = false
    @Published var isLoadingConfig = false
    @Published var isSavingConfig = false
    @Published var settingsFeedback: BannerMessage?

    var onStatusApplied: ((DaemonStatus?) -> Void)?

    private var isStatusFetchInFlight = false

    init(ipcClient: IPCClient = IPCClient()) {
        self.ipcClient = ipcClient
    }

    var isConnected: Bool {
        status != nil
    }

    var activeMode: RunMode? {
        pendingMode ?? status?.mode
    }

    var effectiveOrphanCount: Int {
        if let scan = orphanScan {
            return scan.totalOrphans
        }
        return status?.orphanCount ?? 0
    }

    var effectiveOrphanBytes: Int64 {
        if let scan = orphanScan {
            return scan.totalBytes
        }
        return status?.orphanBytes ?? 0
    }

    var filteredOrphans: [LegacyOrphanItem] {
        guard let items = orphanScan?.items else { return [] }
        if orphanToolFilter == .all { return items }
        return items.filter { $0.tool.lowercased() == orphanToolFilter.rawValue }
    }

    var visibleSelectedOrphanSummary: (conversationCount: Int, fileCount: Int, totalBytes: Int64, selections: [TrashLegacySelection]) {
        var fileCount = 0
        var totalBytes: Int64 = 0
        var selections: [TrashLegacySelection] = []

        for item in filteredOrphans {
            var paths: [String] = []
            for file in item.files {
                let key = OrphanSelectionKey(tool: item.tool, sessionId: item.sessionId, path: file.path)
                if selectedOrphanKeys.contains(key) {
                    paths.append(file.path)
                    fileCount += 1
                    totalBytes += file.sizeBytes
                }
            }
            if !paths.isEmpty {
                selections.append(TrashLegacySelection(tool: item.tool, sessionId: item.sessionId, paths: paths))
            }
        }
        return (selections.count, fileCount, totalBytes, selections)
    }

    // MARK: - Background IPC Helper

    private func runIPC<T: Sendable>(_ work: @escaping @Sendable (IPCClient) throws -> T) async throws -> T {
        let client = self.ipcClient
        let queue = self.ipcQueue
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    let result = try work(client)
                    continuation.resume(returning: result)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func friendlyError(_ error: Error) -> String {
        if let ipcErr = error as? IPCError {
            return ipcErr.userMessage
        }
        return "操作暂时无法完成，请稍后重试。"
    }

    // MARK: - Status & Global Controls

    @Published var isBootstrapping = false
    func bootstrapLocalService() async {
        guard !isBootstrapping, !isConnected, let resources = Bundle.main.resourceURL else { return }
        isBootstrapping = true
        defer { isBootstrapping = false }
        overviewFeedback = BannerMessage(text: "正在准备后台服务…", isError: false)
        let status = await Task.detached {
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/bin/bash")
            task.arguments = [resources.appendingPathComponent("runtime/bin/run-local.sh").path, "install", "--mode", "enforce"]
            do { try task.run(); task.waitUntilExit(); return task.terminationStatus } catch { return -1 }
        }.value
        guard status == 0 else {
            overviewFeedback = BannerMessage(text: status == 22 ? "请先安装新版 Node.js，再点一次初始化。" : "准备失败，请重新初始化。", isError: true)
            return
        }
        for _ in 0..<15 {
            await refreshStatus()
            if isConnected { break }
            try? await Task.sleep(nanoseconds: 300_000_000)
        }
        guard isConnected else {
            overviewFeedback = BannerMessage(text: "服务尚未启动，请重试连接。", isError: true)
            return
        }
        overviewFeedback = BannerMessage(text: "正在扫描本机对话…", isError: false)
        sessionFeedback = nil
        await loadOrphans(refresh: true)
        await loadSessions()
        if let failure = [orphanFeedback, sessionFeedback].compactMap({ $0 }).first(where: { $0.isError }) {
            overviewFeedback = failure
        } else {
            overviewFeedback = BannerMessage(text: "已连接，扫描结束。", isError: false)
        }
    }

    func refreshStatus() async {
        guard !isStatusFetchInFlight else { return }
        isStatusFetchInFlight = true
        defer { isStatusFetchInFlight = false }

        let fetched: DaemonStatus?
        do {
            fetched = try await runIPC { try $0.fetchStatus() }
        } catch {
            fetched = nil
        }

        status = fetched
        pendingMode = nil
        onStatusApplied?(fetched)
    }

    func refreshCurrentTab() async {
        switch selectedTab {
        case .overview: await refreshStatus()
        case .orphans: await loadOrphans(refresh: true)
        case .sessions: await loadSessions()
        case .actions: await loadActions()
        case .settings: await loadConfig()
        }
    }

    func switchMode(_ mode: RunMode) async {
        pendingMode = mode
        overviewFeedback = nil
        do {
            try await runIPC { try $0.setMode(mode) }
            await refreshStatus()
        } catch {
            pendingMode = nil
            overviewFeedback = BannerMessage(text: "切换清理模式失败：\(Self.friendlyError(error))", isError: true)
            await refreshStatus()
        }
    }

    func resetProtectionPause(for tool: ToolStatus) async {
        overviewFeedback = nil
        do {
            try await runIPC { try $0.resetCircuit(tool: tool.tool) }
            overviewFeedback = BannerMessage(text: "已恢复 \(tool.displayName) 的自动清理监控。", isError: false)
            await refreshStatus()
        } catch {
            overviewFeedback = BannerMessage(text: "恢复 \(tool.displayName) 监控失败：\(Self.friendlyError(error))", isError: true)
            await refreshStatus()
        }
    }

    func scanNow() async {
        guard !isScanning else { return }
        isScanning = true
        overviewFeedback = nil
        let isDryRunOnly = (status?.mode != .enforce)
        do {
            try await runIPC { try $0.scanNow(dryRun: isDryRunOnly) }
            overviewFeedback = BannerMessage(
                text: isDryRunOnly ? "扫描检查已完成，当前仅检查未删除任何文件。" : "扫描检查已完成。",
                isError: false
            )
        } catch {
            overviewFeedback = BannerMessage(text: "扫描检查失败：\(Self.friendlyError(error))", isError: true)
        }
        defer { isScanning = false }
        await refreshStatus()
        if orphanScan != nil || selectedTab == .orphans { await loadOrphans(refresh: true, clearFeedback: false) }
        if selectedTab == .sessions || !sessions.isEmpty { await loadSessions() }
        if selectedTab == .actions { await loadActions() }
    }

    // MARK: - Orphans Tab

    func loadOrphans(refresh: Bool, clearFeedback: Bool = true) async {
        guard !isLoadingOrphans else { return }
        isLoadingOrphans = true
        if refresh && clearFeedback {
            orphanFeedback = nil
        }
        do {
            let result = try await runIPC { try $0.scanLegacyOrphans(tool: nil, refresh: refresh) }
            orphanScan = result
            applyDefaultOrphanSelections(from: result)
            ensureValidOrphanSelection()
        } catch {
            orphanFeedback = BannerMessage(text: "比对软件列表失败：\(Self.friendlyError(error))", isError: true)
        }
        isLoadingOrphans = false
        if refresh {
            await refreshStatus()
        }
    }

    private func applyDefaultOrphanSelections(from result: LegacyOrphanScanResult) {
        var nextKeys = Set<OrphanSelectionKey>()
        for item in result.items {
            for file in item.files {
                nextKeys.insert(OrphanSelectionKey(tool: item.tool, sessionId: item.sessionId, path: file.path))
            }
        }
        selectedOrphanKeys.formIntersection(nextKeys)
    }

    func isOrphanConversationChecked(_ item: LegacyOrphanItem) -> Bool {
        item.files.contains { isOrphanFileSelected(item: item, file: $0) }
    }

    private func preferredSelection(for item: LegacyOrphanItem) -> OrphanBatchSelect {
        item.files.contains { $0.confidence == .high } ? .highOnly : .all
    }

    func toggleOrphanConversation(_ item: LegacyOrphanItem) {
        selectFiles(for: item, mode: isOrphanConversationChecked(item) ? .none : preferredSelection(for: item))
    }

    var areAllVisibleOrphansChecked: Bool {
        !filteredOrphans.isEmpty && filteredOrphans.allSatisfy(isOrphanConversationChecked)
    }

    func toggleSelectAllVisibleOrphans() {
        let clear = areAllVisibleOrphansChecked
        for item in filteredOrphans {
            selectFiles(for: item, mode: clear ? .none : preferredSelection(for: item))
        }
    }

    func ensureValidOrphanSelection() {
        let visible = filteredOrphans
        if let current = selectedOrphanId, visible.contains(where: { $0.id == current }) {
            return
        }
        selectedOrphanId = visible.first?.id
    }

    func toggleOrphanFile(item: LegacyOrphanItem, file: LegacyOrphanFile) {
        let key = OrphanSelectionKey(tool: item.tool, sessionId: item.sessionId, path: file.path)
        if selectedOrphanKeys.contains(key) {
            selectedOrphanKeys.remove(key)
        } else {
            selectedOrphanKeys.insert(key)
        }
    }

    func isOrphanFileSelected(item: LegacyOrphanItem, file: LegacyOrphanFile) -> Bool {
        selectedOrphanKeys.contains(OrphanSelectionKey(tool: item.tool, sessionId: item.sessionId, path: file.path))
    }

    func selectedCount(for item: LegacyOrphanItem) -> Int {
        item.files.reduce(0) { acc, file in
            acc + (isOrphanFileSelected(item: item, file: file) ? 1 : 0)
        }
    }

    func selectFiles(for item: LegacyOrphanItem, mode: OrphanBatchSelect) {
        for file in item.files {
            let key = OrphanSelectionKey(tool: item.tool, sessionId: item.sessionId, path: file.path)
            switch mode {
            case .highOnly:
                if file.confidence == .high {
                    selectedOrphanKeys.insert(key)
                } else {
                    selectedOrphanKeys.remove(key)
                }
            case .all:
                selectedOrphanKeys.insert(key)
            case .none:
                selectedOrphanKeys.remove(key)
            }
        }
    }

    func trashSelectedOrphans() async {
        let summary = visibleSelectedOrphanSummary
        guard !summary.selections.isEmpty, !isTrashingOrphans else { return }

        isTrashingOrphans = true
        orphanFeedback = nil
        do {
            let result = try await runIPC { try $0.trashLegacyItems(selections: summary.selections) }
            var msg = "已将 \(result.trashedCount) 项移入系统废纸篓，释放约 \(Formatters.formatBytes(result.freedBytes))，随时可在「清理记录与撤回」中还原。"
            if !result.skipped.isEmpty {
                msg += "另有 \(result.skipped.count) 项因保护规则或状态变化已跳过。"
            }
            orphanFeedback = BannerMessage(text: msg, isError: false)
            isTrashingOrphans = false
            await loadOrphans(refresh: true, clearFeedback: false)
            await loadActions()
            return
        } catch {
            orphanFeedback = BannerMessage(text: "移入废纸篓失败：\(Self.friendlyError(error))", isError: true)
        }
        isTrashingOrphans = false
    }

    // MARK: - Sessions Tab

    func loadSessions() async {
        guard !isLoadingSessions else { return }
        isLoadingSessions = true
        do {
            let fetched = try await runIPC { try $0.listSessions(tool: nil, limit: nil) }
            sessions = fetched
        } catch {
            sessionFeedback = BannerMessage(text: "读取对话列表失败：\(Self.friendlyError(error))", isError: true)
        }
        isLoadingSessions = false
    }

    func loadFiles(for session: SessionItem) async {
        let key = session.id
        guard !loadingFilesKeys.contains(key) else { return }
        loadingFilesKeys.insert(key)
        defer { loadingFilesKeys.remove(key) }

        do {
            let files = try await runIPC { try $0.listFiles(tool: session.tool, sessionId: session.sessionId) }
            filesBySessionKey[key] = files
        } catch {
            sessionFeedback = BannerMessage(text: "读取对话文件失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    func loadVersions(for fileId: Int) async {
        guard !loadingVersionFileIds.contains(fileId) else { return }
        loadingVersionFileIds.insert(fileId)
        defer { loadingVersionFileIds.remove(fileId) }

        do {
            let versions = try await runIPC { try $0.listVersions(fileId: fileId) }
            versionsByFileId[fileId] = versions
        } catch {
            sessionFeedback = BannerMessage(text: "读取历史版本失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    @Published var isAdoptingAll = false
    @Published var showAdoptAllConfirm = false

    func adoptAllSessions(toolFilter: ToolFilter) async {
        guard !isAdoptingAll else { return }
        isAdoptingAll = true
        defer { isAdoptingAll = false }
        do {
            let tool = toolFilter == .all ? nil : toolFilter.rawValue
            let result = try await runIPC { try $0.adoptAllSessions(tool: tool) }
            await loadSessions()
            await refreshStatus()
            let skipped = result.skippedRestoredCount > 0 ? "，已跳过 \(result.skippedRestoredCount) 个从废纸篓救回的对话" : ""
            sessionFeedback = BannerMessage(text: "已将 \(result.adoptedCount) 个旧对话纳入自动清理\(skipped)。", isError: false)
        } catch {
            sessionFeedback = BannerMessage(text: "纳入自动清理失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    func adoptSession(_ session: SessionItem) async {
        sessionFeedback = nil
        do {
            let updated = try await runIPC {
                try $0.adoptSession(tool: session.tool, sessionId: session.sessionId, title: session.title)
            }
            if let idx = sessions.firstIndex(where: { $0.id == updated.id }) {
                sessions[idx] = updated
            }
            sessionFeedback = BannerMessage(text: "已将「\(session.displayTitle)」纳入自动清理追踪。", isError: false)
            await loadFiles(for: updated)
            await refreshStatus()
        } catch {
            sessionFeedback = BannerMessage(text: "纳入自动清理失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    func restoreSession(_ session: SessionItem) async {
        sessionFeedback = nil
        do {
            let outcome = try await runIPC { try $0.restore(target: session.sessionId, targetType: "session") }
            sessionFeedback = BannerMessage(
                text: "已还原「\(session.displayTitle)」（共 \(outcome.restoredPaths.count) 项）。",
                isError: false
            )
            await loadSessions()
            await loadActions()
            await refreshStatus()
        } catch {
            sessionFeedback = BannerMessage(text: "还原对话失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    func toggleFileProtection(_ file: TrackedFileItem, for session: SessionItem) async {
        let nextProtected = !file.protected
        sessionFeedback = nil
        do {
            let updated = try await runIPC {
                try $0.setFileProtection(
                    path: file.absPath,
                    isProtected: nextProtected,
                    reason: nextProtected ? "用户在管理窗口设为保护防删" : nil
                )
            }
            if var list = filesBySessionKey[session.id],
               let idx = list.firstIndex(where: { $0.id == updated.id })
            {
                list[idx] = updated
                filesBySessionKey[session.id] = list
            }
            sessionFeedback = BannerMessage(
                text: nextProtected ? "已开启「\(file.relPath)」的防删保护。" : "已取消「\(file.relPath)」的防删保护。",
                isError: false
            )
        } catch {
            sessionFeedback = BannerMessage(text: "更新文件保护状态失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    func restoreFileVersion(_ version: FileVersionItem, fileName: String, session: SessionItem) async {
        sessionFeedback = nil
        do {
            _ = try await runIPC { try $0.restore(target: String(version.id), targetType: "version") }
            sessionFeedback = BannerMessage(text: "已将「\(fileName)」恢复到第 \(version.versionNo) 版。", isError: false)
            await loadFiles(for: session)
            await loadVersions(for: version.fileId)
            await loadActions()
        } catch {
            sessionFeedback = BannerMessage(text: "恢复历史版本失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    // MARK: - Actions Tab

    func loadActions() async {
        guard !isLoadingActions else { return }
        isLoadingActions = true
        do {
            let fetched = try await runIPC { try $0.listActions(tool: nil, limit: 0) }
            actions = fetched
        } catch {
            actionFeedback = BannerMessage(text: "读取清理记录失败：\(Self.friendlyError(error))", isError: true)
        }
        isLoadingActions = false
    }

    @Published var isClearingActions = false
    func clearActions() async {
        guard !isClearingActions else { return }
        isClearingActions = true
        defer { isClearingActions = false }
        let tool = actionToolFilter == .all ? nil : actionToolFilter.rawValue
        do {
            let count = try await runIPC { try $0.clearActions(tool: tool) }
            actionFeedback = BannerMessage(text: "已清除 \(count) 条清理记录。", isError: false)
            await loadActions()
            await refreshStatus()
        } catch {
            actionFeedback = BannerMessage(text: "清除失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    func restoreAction(_ action: CleanupActionItem) async {
        guard !restoringActionIds.contains(action.id) else { return }
        restoringActionIds.insert(action.id)
        actionFeedback = nil
        defer { restoringActionIds.remove(action.id) }

        do {
            let outcome = try await runIPC { try $0.restore(target: String(action.id), targetType: "action") }
            let countText = outcome.restoredPaths.isEmpty ? "" : "（共 \(outcome.restoredPaths.count) 项）"
            actionFeedback = BannerMessage(text: "已原位还原\(countText)。", isError: false)
            orphanScan = nil
            await loadSessions()
            await loadActions()
            await refreshStatus()
        } catch {
            actionFeedback = BannerMessage(text: "还原失败：\(Self.friendlyError(error))", isError: true)
        }
    }

    // MARK: - Settings Tab

    var isSettingsDirty: Bool {
        guard let cfg = config else { return false }
        let currentMB = max(1, Int(cfg.maxVersionFileSizeBytes / (1024 * 1024)))
        return !draftNewRuleInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || draftDeleteCooldownSec != cfg.deleteCooldownSec
            || historyLimitToSave != cfg.maxHistoryVersions
            || draftMaxVersionFileSizeMB != currentMB
            || draftProtectedRules != cfg.protectedGlobs
            || draftAutoPruneCleanWorktrees != cfg.codex.autoPruneCleanWorktrees
    }

    func hydrateSettingsDraft() {
        guard let cfg = config else { return }
        draftDeleteCooldownSec = cfg.deleteCooldownSec
        draftEnableHistoryVersions = cfg.maxHistoryVersions > 0
        if draftEnableHistoryVersions {
            draftMaxHistoryVersions = cfg.maxHistoryVersions
        } else if let remembered = UserDefaults.standard.object(forKey: "lastHistoryLimit") as? Int,
                  (1...50).contains(remembered) {
            draftMaxHistoryVersions = remembered
        }
        draftMaxVersionFileSizeMB = max(1, Int(cfg.maxVersionFileSizeBytes / (1024 * 1024)))
        draftProtectedRules = cfg.protectedGlobs
        draftAutoPruneCleanWorktrees = cfg.codex.autoPruneCleanWorktrees
        didHydrateSettings = true
    }

    func addProtectedRuleDraft() {
        let trimmed = draftNewRuleInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if !draftProtectedRules.contains(trimmed) {
            draftProtectedRules.append(trimmed)
        } else {
            settingsFeedback = BannerMessage(text: "该路径规则已在列表中。", isError: false)
        }
        draftNewRuleInput = ""
    }

    func loadConfig() async {
        guard !isLoadingConfig else { return }
        isLoadingConfig = true
        do {
            let response = try await runIPC { try $0.getConfig() }
            let shouldHydrate = !didHydrateSettings || !isSettingsDirty
            config = response.config
            if shouldHydrate { hydrateSettingsDraft() }
        } catch {
            settingsFeedback = BannerMessage(text: "读取设置失败：\(Self.friendlyError(error))", isError: true)
        }
        isLoadingConfig = false
    }

    func saveSettings(
        deleteCooldownSec: Int,
        maxHistoryVersions: Int,
        maxVersionFileSizeMB: Int,
        autoPruneCleanWorktrees: Bool
    ) async {
        guard !isSavingConfig else { return }

        guard (0...3600).contains(deleteCooldownSec) else {
            settingsFeedback = BannerMessage(text: "等待时间需在 0 到 3600 秒之间。", isError: true)
            return
        }
        guard (0...50).contains(maxHistoryVersions) else {
            settingsFeedback = BannerMessage(text: "历史版本数量需在 0 到 50 个之间。", isError: true)
            return
        }
        guard (1...2048).contains(maxVersionFileSizeMB) else {
            settingsFeedback = BannerMessage(text: "跳过备份的文件体积需在 1 到 2048 MB 之间。", isError: true)
            return
        }

        addProtectedRuleDraft()
        let cleanedRules = draftProtectedRules
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let maxBytes = Int64(maxVersionFileSizeMB) * 1024 * 1024

        isSavingConfig = true
        settingsFeedback = nil
        do {
            let updated = try await runIPC { client in
                let patch: [String: Any] = [
                    "deleteCooldownSec": deleteCooldownSec,
                    "maxHistoryVersions": maxHistoryVersions,
                    "maxVersionFileSizeBytes": maxBytes,
                    "protectedGlobs": cleanedRules,
                    "codex": [
                        "autoPruneCleanWorktrees": autoPruneCleanWorktrees,
                    ],
                ]
                return try client.updateConfig(patch: patch)
            }
            UserDefaults.standard.set(draftMaxHistoryVersions, forKey: "lastHistoryLimit")
            config = updated.config
            hydrateSettingsDraft()
            settingsFeedback = BannerMessage(text: "设置已保存并立即生效。", isError: false)
            await refreshStatus()
        } catch {
            settingsFeedback = BannerMessage(text: "保存设置失败：\(Self.friendlyError(error))", isError: true)
        }
        isSavingConfig = false
    }

    // MARK: - Finder Helper

    func openInFinder(_ path: String, tab: SidebarTab) {
        guard !Self.revealInFinder(path) else { return }
        let message = BannerMessage(text: "该文件或文件夹已不存在。", isError: false)
        switch tab {
        case .overview: overviewFeedback = message
        case .orphans: orphanFeedback = message
        case .sessions: sessionFeedback = message
        case .actions: actionFeedback = message
        case .settings: settingsFeedback = message
        }
    }

    static func revealInFinder(_ path: String) -> Bool {
        guard path.hasPrefix("/") else { return false }
        let fm = FileManager.default
        let url = URL(fileURLWithPath: path)
        if fm.fileExists(atPath: path) {
            return NSWorkspace.shared.selectFile(url.path, inFileViewerRootedAtPath: "")
        }
        let parent = url.deletingLastPathComponent()
        var directory: ObjCBool = false
        return fm.fileExists(atPath: parent.path, isDirectory: &directory) && directory.boolValue && NSWorkspace.shared.open(parent)
    }
}

enum OrphanBatchSelect {
    case highOnly
    case all
    case none
}

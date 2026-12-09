import Foundation

struct AdoptAllResult: Decodable {
    let adoptedCount: Int
    let boundExistingCount: Int
    let skippedRestoredCount: Int
    let totalEligible: Int
}

enum AppInfo {
    static let name = "AI Session Manager"
    static let displayName = "AI 对话文件清理助手"
    static let version = "2.0.0"
    static let bundleIdentifier = "com.aisessionmanager.menubar"
    static let defaultGlobalSessionsDir = NSHomeDirectory() + "/AI-Sessions"
    static let defaultLogsDir = NSHomeDirectory() + "/Library/Application Support/ai-session-manager/logs"
    static let defaultSocketPath = NSHomeDirectory() + "/Library/Application Support/ai-session-manager/daemon.sock"
}

enum SidebarTab: String, CaseIterable, Identifiable {
    case overview
    case orphans
    case sessions
    case actions
    case settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: return "总览"
        case .orphans: return "已删对话清理"
        case .sessions: return "全部对话"
        case .actions: return "清理记录与撤回"
        case .settings: return "偏好设置"
        }
    }

    var symbolName: String {
        switch self {
        case .overview: return "square.grid.2x2"
        case .orphans: return "trash"
        case .sessions: return "bubble.left.and.bubble.right"
        case .actions: return "clock.arrow.circlepath"
        case .settings: return "gearshape"
        }
    }
}

enum ToolFilter: String, CaseIterable, Identifiable {
    case all = "all"
    case codex = "codex"
    case antigravity = "antigravity"
    case dsh = "dsh"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        case .dsh: return "DSH"
        }
    }

    var allToolsTitle: String {
        self == .all ? "全部软件" : title
    }

    var toolParam: String? {
        self == .all ? nil : rawValue
    }
}

enum SessionStatusFilter: String, CaseIterable, Identifiable, Sendable {
    case all
    case managed
    case archived
    case legacy
    case trashed

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部状态"
        case .managed: return "自动追踪中"
        case .archived: return "已归档"
        case .legacy: return "旧对话"
        case .trashed: return "已删除"
        }
    }

    func matches(_ session: SessionItem) -> Bool {
        switch self {
        case .all: return true
        case .managed: return !session.isLegacyUnmanaged && (session.lifecycleState == "active" || session.lifecycleState == "pending_delete")
        case .archived: return session.lifecycleState == "archived"
        case .legacy: return session.isLegacyUnmanaged && !session.isTrashed
        case .trashed: return session.isTrashed
        }
    }
}

struct PendingVersionRestore: Equatable, Sendable {
    let version: FileVersionItem
    let fileName: String
}

enum Formatters {
    private static let byteFormatter: ByteCountFormatter = {
        let f = ByteCountFormatter()
        f.countStyle = .file
        f.allowedUnits = [.useBytes, .useKB, .useMB, .useGB]
        return f
    }()

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    private static let displayDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "MM-dd HH:mm"
        return f
    }()

    private static let fullDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return f
    }()

    static func formatBytes(_ bytes: Int64) -> String {
        if bytes <= 0 { return "0 KB" }
        return byteFormatter.string(fromByteCount: bytes)
    }

    static func parseISO(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        return isoWithFractional.date(from: raw) ?? isoPlain.date(from: raw)
    }

    static func formatTimestamp(_ raw: String?, includeYear: Bool = false) -> String {
        guard let date = parseISO(raw) else { return "未知时间" }
        return includeYear ? fullDateFormatter.string(from: date) : displayDateFormatter.string(from: date)
    }

    static func toolDisplayName(_ tool: String) -> String {
        switch tool.lowercased() {
        case "codex": return "Codex"
        case "antigravity": return "Antigravity"
        case "dsh": return "DSH"
        default: return tool.capitalized
        }
    }

    static func toolSortOrder(_ tool: String) -> Int {
        switch tool.lowercased() {
        case "codex": return 0
        case "antigravity": return 1
        case "dsh": return 2
        default: return 99
        }
    }

    static func actionLabel(_ actionType: String) -> String {
        switch actionType {
        case "archive": return "自动归档"
        case "restore_archive": return "恢复归档"
        case "external_delete": return "文件被移除"
        case "trash": return "移入废纸篓"
        case "restore_trash": return "已还原"
        case "prune_version": return "清理旧版本"
        case "restore_version": return "恢复历史版本"
        case "dry_run_plan": return "仅预览"
        case "worktree_advisory": return "临时代码副本提醒"
        case "worktree_prune": return "清理临时代码副本"
        default: return "常规清理"
        }
    }

    static func actionStatusLabel(_ status: String?) -> String {
        switch status {
        case "completed", "ok": return "已完成"
        case "reverted": return "已撤回"
        case "planned": return "仅预览"
        case "skipped": return "已跳过"
        case "failed": return "未完成"
        default: return "已记录"
        }
    }

    static func fileStatusLabel(_ status: String) -> String {
        switch status {
        case "active": return "使用中"
        case "archived": return "已归档"
        case "trashed": return "已在废纸篓"
        default: return "正常"
        }
    }

    static func abbreviateHomePath(_ path: String) -> String {
        let home = NSHomeDirectory()
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~" + String(path.dropFirst(home.count))
        }
        return path
    }
}

enum RunMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case enforce = "enforce"
    case dryRun = "dry_run"
    case paused = "paused"

    var id: String { rawValue }

    var headerLabel: String {
        switch self {
        case .enforce: return "自动清理：已开启"
        case .dryRun: return "只检查不删除"
        case .paused: return "已暂停"
        }
    }

    var menuTitle: String {
        switch self {
        case .enforce: return "开启自动清理"
        case .dryRun: return "只检查不删除"
        case .paused: return "暂停自动清理"
        }
    }

    var segmentTitle: String {
        switch self {
        case .enforce: return "开启自动清理"
        case .dryRun: return "只检查不删除"
        case .paused: return "暂停"
        }
    }
}

struct ToolStatus: Codable, Equatable, Identifiable, Sendable {
    let tool: String
    let installed: Bool
    let version: String?
    let circuitOpen: Bool
    let circuitReason: String?
    let managedCount: Int
    let legacyCount: Int
    let activeCount: Int?
    let archivedCount: Int?

    var id: String { tool }
    var displayName: String { Formatters.toolDisplayName(tool) }
    var sortOrder: Int { Formatters.toolSortOrder(tool) }

    var statusLine: String {
        if !installed {
            return "\(displayName) · 未安装"
        }
        if circuitOpen {
            return "\(displayName) · 检测到软件更新，已暂停保护"
        }
        return "\(displayName) · 正常（追踪中 \(managedCount) · 旧对话 \(legacyCount)）"
    }

    var countsSummary: String {
        if !installed {
            return "未安装"
        }
        return "追踪中 \(managedCount) · 已归档 \(archivedCount ?? 0) · 旧对话 \(legacyCount)"
    }
}

struct RecentAction: Codable, Equatable, Identifiable, Sendable {
    let id: Int?
    let actionType: String
    let tool: String
    let sessionId: String?
    let sessionTitle: String?
    let sourcePath: String?
    let targetPath: String?
    let status: String?
    let createdAt: String?

    var actionLabel: String { Formatters.actionLabel(actionType) }

    var shortSubject: String {
        if let title = sessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
        if let src = sourcePath, !src.isEmpty {
            let name = URL(fileURLWithPath: src).lastPathComponent
            if !name.isEmpty { return name }
        }
        guard let sid = sessionId, !sid.isEmpty else { return "—" }
        return String(sid.prefix(8))
    }

    var menuLine: String {
        "\(actionLabel) · \(Formatters.toolDisplayName(tool)) · \(shortSubject)"
    }
}

struct DaemonStatus: Codable, Equatable, Sendable {
    let mode: RunMode
    let pid: Int?
    let startedAt: String?
    let uptimeSec: Double?
    let dataDir: String?
    let archiveDir: String?
    let logPath: String?
    let tools: [ToolStatus]
    let recentActions: [RecentAction]
    let orphanCount: Int?
    let orphanBytes: Int64?

    private enum CodingKeys: String, CodingKey {
        case mode, pid, startedAt, uptimeSec, dataDir, archiveDir, logPath, tools, recentActions, orphanCount, orphanBytes
    }

    init(
        mode: RunMode,
        pid: Int? = nil,
        startedAt: String? = nil,
        uptimeSec: Double? = nil,
        dataDir: String? = nil,
        archiveDir: String? = nil,
        logPath: String? = nil,
        tools: [ToolStatus] = [],
        recentActions: [RecentAction] = [],
        orphanCount: Int? = nil,
        orphanBytes: Int64? = nil
    ) {
        self.mode = mode
        self.pid = pid
        self.startedAt = startedAt
        self.uptimeSec = uptimeSec
        self.dataDir = dataDir
        self.archiveDir = archiveDir
        self.logPath = logPath
        self.tools = tools
        self.recentActions = recentActions
        self.orphanCount = orphanCount
        self.orphanBytes = orphanBytes
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mode = try c.decode(RunMode.self, forKey: .mode)
        pid = try c.decodeIfPresent(Int.self, forKey: .pid)
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt)
        uptimeSec = try c.decodeIfPresent(Double.self, forKey: .uptimeSec)
        dataDir = try c.decodeIfPresent(String.self, forKey: .dataDir)
        archiveDir = try c.decodeIfPresent(String.self, forKey: .archiveDir)
        logPath = try c.decodeIfPresent(String.self, forKey: .logPath)
        tools = try c.decodeIfPresent([ToolStatus].self, forKey: .tools) ?? []
        recentActions = try c.decodeIfPresent([RecentAction].self, forKey: .recentActions) ?? []
        orphanCount = try c.decodeIfPresent(Int.self, forKey: .orphanCount)
        orphanBytes = try c.decodeIfPresent(Int64.self, forKey: .orphanBytes)
    }

    var sortedTools: [ToolStatus] {
        tools.sorted { lhs, rhs in
            if lhs.sortOrder != rhs.sortOrder {
                return lhs.sortOrder < rhs.sortOrder
            }
            return lhs.tool < rhs.tool
        }
    }

    var trippedTools: [ToolStatus] {
        sortedTools.filter { $0.installed && $0.circuitOpen }
    }

    var hasCircuitOpen: Bool {
        !trippedTools.isEmpty
    }
}

// MARK: - Sessions, Files, Versions, Actions

enum SessionSortOrder: String, CaseIterable, Identifiable {
    case recent = "按最近活跃", size = "按占用空间"
    var id: Self { self }
}

@propertyWrapper struct ByteCount: Codable, Equatable, Sendable {
    var wrappedValue: Int64 = 0
    init() {}
    init(from decoder: Decoder) throws { wrappedValue = try decoder.singleValueContainer().decode(Int64.self) }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        try value.encode(wrappedValue)
    }
}
extension KeyedDecodingContainer {
    func decode(_ type: ByteCount.Type, forKey key: Key) throws -> ByteCount {
        try decodeIfPresent(type, forKey: key) ?? ByteCount()
    }
}

@propertyWrapper struct DefaultFalse: Codable, Equatable, Sendable {
    var wrappedValue = false
    init() {}
    init(from decoder: Decoder) throws { wrappedValue = try decoder.singleValueContainer().decode(Bool.self) }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        try value.encode(wrappedValue)
    }
}

extension KeyedDecodingContainer {
    func decode(_ type: DefaultFalse.Type, forKey key: Key) throws -> DefaultFalse {
        try decodeIfPresent(type, forKey: key) ?? DefaultFalse()
    }
}

struct SessionItem: Codable, Equatable, Identifiable, Sendable {
    @DefaultFalse var hasRestorableTrash: Bool
    @ByteCount var diskSizeBytes: Int64
    @ByteCount var toolDataBytes: Int64
    @ByteCount var workspaceBytes: Int64
    let tool: String
    let sessionId: String
    let title: String?
    let projectRoot: String?
    let tierRoot: String?
    let workspacePath: String?
    let archivePath: String?
    let worktreePath: String?
    let managementState: String
    let lifecycleState: String
    let pendingDeleteSince: String?
    let isRunning: Bool
    let createdAt: String
    let lastSeenAt: String
    let updatedAt: String

    var id: String { "\(tool):\(sessionId)" }

    var displayTitle: String {
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            return t
        }
        return "对话 \(String(sessionId.prefix(8)))"
    }

    var isLegacyUnmanaged: Bool {
        managementState == "legacy_unmanaged"
    }

    var isTrashed: Bool {
        lifecycleState == "trashed"
    }

    var statusLabel: String {
        if isTrashed {
            return hasRestorableTrash ? "已移入废纸篓" : "已在软件中删除"
        }
        if managementState == "legacy_unmanaged" {
            return "旧对话（未开启自动清理）"
        }
        switch lifecycleState {
        case "active": return "自动追踪中"
        case "archived": return "已归档"
        case "pending_delete": return "等待删除"
        default: return "自动追踪中"
        }
    }

    var temporaryFolderPath: String? {
        if lifecycleState == "archived", let archivePath, !archivePath.isEmpty {
            return archivePath
        }
        if let workspacePath, !workspacePath.isEmpty {
            return workspacePath
        }
        if let archivePath, !archivePath.isEmpty {
            return archivePath
        }
        return nil
    }
}

struct TrackedFileItem: Codable, Equatable, Identifiable, Sendable {
    let id: Int
    let tool: String
    let sessionId: String
    let relPath: String
    let absPath: String
    let contentHash: String?
    let sizeBytes: Int64
    let `protected`: Bool
    let protectReason: String?
    let status: String
    let createdAt: String
    let updatedAt: String
}

struct FileVersionItem: Codable, Equatable, Identifiable, Sendable {
    let id: Int
    let fileId: Int
    let versionNo: Int
    let snapshotPath: String
    let contentHash: String
    let sizeBytes: Int64
    let createdAt: String
    let prunedAt: String?

    var isAvailable: Bool {
        prunedAt == nil
    }
}

enum ActionTriggerSource: String, Codable, CaseIterable, Identifiable, Sendable {
    case aiAgent = "ai_agent", ruleAuto = "rule_auto", userManual = "user_manual"
    var id: Self { self }
}

enum ActionSourceFilter: String, CaseIterable, Identifiable {
    case all = "全部来源", ai = "AI 删除", rule = "规则清理", manual = "用户手动"
    var id: Self { self }
    func matches(_ source: ActionTriggerSource) -> Bool {
        self == .all || (self == .ai && source == .aiAgent) ||
        (self == .rule && source == .ruleAuto) || (self == .manual && source == .userManual)
    }
}

struct CleanupActionItem: Codable, Equatable, Identifiable, Sendable {
    let id: Int
    let actionType: String
    let tool: String
    let sessionId: String
    let sessionTitle: String?
    let sourcePath: String?
    let targetPath: String?
    let status: String
    let ruleName: String?
    let detailJson: String?
    let createdAt: String
    let revertedAt: String?
    private let recordedSource: String?
    enum CodingKeys: String, CodingKey {
        case id, actionType, tool, sessionId, sessionTitle, sourcePath, targetPath, status, ruleName, detailJson, createdAt, revertedAt
        case recordedSource = "triggerSource"
    }
    var triggerSource: ActionTriggerSource {
        if let recordedSource, let value = ActionTriggerSource(rawValue: recordedSource) { return value }
        if ["restore_archive", "restore_trash", "restore_version"].contains(actionType) { return .userManual }
        if let detailJson, let detail = try? JSONSerialization.jsonObject(with: Data(detailJson.utf8)) as? [String: Any],
           detail["scope"] as? String == "legacy_orphan" { return .userManual }
        return .ruleAuto
    }
    var sourceBadgeLabel: String {
        let deletion = actionType == "trash" || actionType == "external_delete"
        switch triggerSource {
        case .aiAgent: return deletion ? "AI 删除" : "AI 触发"
        case .ruleAuto:
            let fullName = ruleName ?? actionLabel
            return "规则：" + String(fullName.prefix { $0 != "（" })
        case .userManual: return deletion ? "用户手动删除" : "用户手动"
        }
    }

    var actionLabel: String { Formatters.actionLabel(actionType) }
    var statusLabel: String { Formatters.actionStatusLabel(status) }

    var canRestore: Bool {
        (actionType == "trash" || actionType == "archive") && status == "completed" && revertedAt == nil
    }

    var displayPath: String {
        if let src = sourcePath, !src.isEmpty {
            return src
        }
        if let dst = targetPath, !dst.isEmpty {
            return dst
        }
        return "对话 \(String(sessionId.prefix(8)))"
    }
}

struct RestoreOutcomeData: Codable, Equatable, Sendable {
    let kind: String
    let restoredPaths: [String]
    let collided: Bool
}

// MARK: - Config

struct CodexSettings: Codable, Equatable, Sendable {
    var autoPruneCleanWorktrees: Bool
}

struct AppGlobalConfig: Codable, Equatable, Sendable {
    var mode: RunMode
    var globalSessionsDir: String?
    var deleteCooldownSec: Int
    var maxHistoryVersions: Int
    var maxVersionFileSizeBytes: Int64
    var protectedGlobs: [String]
    var codex: CodexSettings

    private enum CodingKeys: String, CodingKey {
        case mode, globalSessionsDir, deleteCooldownSec, maxHistoryVersions, maxVersionFileSizeBytes, protectedGlobs, codex
    }

    init(
        mode: RunMode = .enforce,
        globalSessionsDir: String? = AppInfo.defaultGlobalSessionsDir,
        deleteCooldownSec: Int = 15,
        maxHistoryVersions: Int = 3,
        maxVersionFileSizeBytes: Int64 = 50 * 1024 * 1024,
        protectedGlobs: [String] = ["deliverables/**", "assets/**", "public/**"],
        codex: CodexSettings = CodexSettings(autoPruneCleanWorktrees: false)
    ) {
        self.mode = mode
        self.globalSessionsDir = globalSessionsDir
        self.deleteCooldownSec = deleteCooldownSec
        self.maxHistoryVersions = maxHistoryVersions
        self.maxVersionFileSizeBytes = maxVersionFileSizeBytes
        self.protectedGlobs = protectedGlobs
        self.codex = codex
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mode = try c.decodeIfPresent(RunMode.self, forKey: .mode) ?? .dryRun
        globalSessionsDir = try c.decodeIfPresent(String.self, forKey: .globalSessionsDir)
        deleteCooldownSec = try c.decodeIfPresent(Int.self, forKey: .deleteCooldownSec) ?? 15
        maxHistoryVersions = try c.decodeIfPresent(Int.self, forKey: .maxHistoryVersions) ?? 3
        maxVersionFileSizeBytes = try c.decodeIfPresent(Int64.self, forKey: .maxVersionFileSizeBytes) ?? (50 * 1024 * 1024)
        protectedGlobs = try c.decodeIfPresent([String].self, forKey: .protectedGlobs) ?? []
        codex = try c.decodeIfPresent(CodexSettings.self, forKey: .codex) ?? CodexSettings(autoPruneCleanWorktrees: false)
    }
}

struct ConfigResponseData: Codable, Equatable, Sendable {
    let config: AppGlobalConfig
    let configPath: String?
}

// MARK: - Legacy Orphan Scan & Trash

enum OrphanConfidence: String, Codable, Equatable, Sendable {
    case high
    case medium

    var label: String {
        switch self {
        case .high: return "确认属于此对话"
        case .medium: return "推测可能相关"
        }
    }

    var defaultSelected: Bool {
        self == .high
    }
}

struct OrphanSelectionKey: Hashable, Sendable {
    let tool: String
    let sessionId: String
    let path: String
}

struct LegacyOrphanFile: Codable, Equatable, Identifiable, Sendable {
    let path: String
    let name: String
    let isDirectory: Bool
    let sizeBytes: Int64
    let confidence: OrphanConfidence
    let kind: String?
    let reasonZh: String
    let defaultSelected: Bool
    let lastModifiedAt: String?

    var id: String { path }

    var displayName: String {
        name.isEmpty ? URL(fileURLWithPath: path).lastPathComponent : name
    }

    private enum CodingKeys: String, CodingKey {
        case path, name, isDirectory, sizeBytes, confidence, kind, reasonZh, defaultSelected, lastModifiedAt
    }

    init(
        path: String,
        name: String? = nil,
        isDirectory: Bool,
        sizeBytes: Int64,
        confidence: OrphanConfidence,
        kind: String? = nil,
        reasonZh: String,
        defaultSelected: Bool? = nil,
        lastModifiedAt: String? = nil
    ) {
        self.path = path
        self.name = name ?? URL(fileURLWithPath: path).lastPathComponent
        self.isDirectory = isDirectory
        self.sizeBytes = sizeBytes
        self.confidence = confidence
        self.kind = kind
        self.reasonZh = reasonZh
        self.defaultSelected = defaultSelected ?? confidence.defaultSelected
        self.lastModifiedAt = lastModifiedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decode(String.self, forKey: .path)
        let decodedName = try c.decodeIfPresent(String.self, forKey: .name)
        name = (decodedName?.isEmpty == false) ? decodedName! : URL(fileURLWithPath: path).lastPathComponent
        isDirectory = try c.decodeIfPresent(Bool.self, forKey: .isDirectory) ?? false
        sizeBytes = try c.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        confidence = try c.decodeIfPresent(OrphanConfidence.self, forKey: .confidence) ?? .medium
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        reasonZh = try c.decodeIfPresent(String.self, forKey: .reasonZh) ?? "软件中已无此对话，但硬盘仍残留相关文件"
        defaultSelected = try c.decodeIfPresent(Bool.self, forKey: .defaultSelected) ?? confidence.defaultSelected
        lastModifiedAt = try c.decodeIfPresent(String.self, forKey: .lastModifiedAt)
    }
}

struct LegacyOrphanItem: Codable, Equatable, Identifiable, Sendable {
    let tool: String
    let sessionId: String
    let title: String?
    let projectRoot: String?
    let lastModifiedAt: String?
    let totalSizeBytes: Int64
    let highConfidenceCount: Int
    let mediumConfidenceCount: Int
    let files: [LegacyOrphanFile]

    var id: String { "\(tool):\(sessionId)" }

    var displayTitle: String {
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            return t
        }
        return "已删对话 \(String(sessionId.prefix(8)))"
    }

    var primaryConfidence: OrphanConfidence {
        highConfidenceCount > 0 ? .high : .medium
    }

    private enum CodingKeys: String, CodingKey {
        case tool, sessionId, title, projectRoot, lastModifiedAt, totalSizeBytes, highConfidenceCount, mediumConfidenceCount, files
    }

    init(
        tool: String,
        sessionId: String,
        title: String?,
        projectRoot: String? = nil,
        lastModifiedAt: String?,
        totalSizeBytes: Int64? = nil,
        highConfidenceCount: Int? = nil,
        mediumConfidenceCount: Int? = nil,
        files: [LegacyOrphanFile]
    ) {
        self.tool = tool
        self.sessionId = sessionId
        self.title = title
        self.projectRoot = projectRoot
        self.lastModifiedAt = lastModifiedAt
        self.files = files
        self.totalSizeBytes = totalSizeBytes ?? files.reduce(Int64(0)) { $0 + $1.sizeBytes }
        self.highConfidenceCount = highConfidenceCount ?? files.filter { $0.confidence == .high }.count
        self.mediumConfidenceCount = mediumConfidenceCount ?? files.filter { $0.confidence == .medium }.count
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tool = try c.decode(String.self, forKey: .tool)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        projectRoot = try c.decodeIfPresent(String.self, forKey: .projectRoot)
        lastModifiedAt = try c.decodeIfPresent(String.self, forKey: .lastModifiedAt)
        files = try c.decodeIfPresent([LegacyOrphanFile].self, forKey: .files) ?? []
        let computedSize = files.reduce(Int64(0)) { $0 + $1.sizeBytes }
        totalSizeBytes = try c.decodeIfPresent(Int64.self, forKey: .totalSizeBytes) ?? computedSize
        highConfidenceCount = try c.decodeIfPresent(Int.self, forKey: .highConfidenceCount)
            ?? files.filter { $0.confidence == .high }.count
        mediumConfidenceCount = try c.decodeIfPresent(Int.self, forKey: .mediumConfidenceCount)
            ?? files.filter { $0.confidence == .medium }.count
    }
}

struct LegacyOrphanScanResult: Codable, Equatable, Sendable {
    let scannedAt: String
    let totalOrphans: Int
    let totalBytes: Int64
    let items: [LegacyOrphanItem]

    private enum CodingKeys: String, CodingKey {
        case scannedAt, totalOrphans, totalBytes, items
    }

    init(scannedAt: String, totalOrphans: Int, totalBytes: Int64, items: [LegacyOrphanItem]) {
        self.scannedAt = scannedAt
        self.totalOrphans = totalOrphans
        self.totalBytes = totalBytes
        self.items = items
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        scannedAt = try c.decodeIfPresent(String.self, forKey: .scannedAt) ?? ""
        items = try c.decodeIfPresent([LegacyOrphanItem].self, forKey: .items) ?? []
        totalOrphans = try c.decodeIfPresent(Int.self, forKey: .totalOrphans) ?? items.count
        let sum = items.reduce(Int64(0)) { $0 + $1.totalSizeBytes }
        totalBytes = try c.decodeIfPresent(Int64.self, forKey: .totalBytes) ?? sum
    }
}

struct TrashLegacySelection: Sendable {
    let tool: String
    let sessionId: String
    let paths: [String]

    var dictionary: [String: Any] {
        [
            "tool": tool,
            "sessionId": sessionId,
            "paths": paths,
        ]
    }
}

struct TrashLegacySkipped: Codable, Equatable, Sendable {
    let path: String
    let reason: String
}

struct TrashLegacyResult: Codable, Equatable, Sendable {
    let trashedCount: Int
    let freedBytes: Int64
    let actions: [CleanupActionItem]
    let skipped: [TrashLegacySkipped]

    private enum CodingKeys: String, CodingKey {
        case trashedCount, freedBytes, actions, skipped
    }

    init(trashedCount: Int, freedBytes: Int64, actions: [CleanupActionItem] = [], skipped: [TrashLegacySkipped] = []) {
        self.trashedCount = trashedCount
        self.freedBytes = freedBytes
        self.actions = actions
        self.skipped = skipped
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        trashedCount = try c.decodeIfPresent(Int.self, forKey: .trashedCount) ?? 0
        freedBytes = try c.decodeIfPresent(Int64.self, forKey: .freedBytes) ?? 0
        actions = try c.decodeIfPresent([CleanupActionItem].self, forKey: .actions) ?? []
        skipped = try c.decodeIfPresent([TrashLegacySkipped].self, forKey: .skipped) ?? []
    }
}

// MARK: - Envelopes & Tracker

struct IpcEnvelope<T: Decodable>: Decodable {
    let ok: Bool
    let data: T?
    let error: String?
}

struct GenericIpcResponse: Decodable {
    let ok: Bool
    let error: String?
}

struct CircuitTripTracker {
    private(set) var notifiedTools: Set<String> = []

    /// Returns tools that newly entered `circuitOpen == true` since the last check.
    mutating func update(tools: [ToolStatus]) -> [ToolStatus] {
        let currentlyTripped = Set(tools.filter { $0.installed && $0.circuitOpen }.map(\.tool))
        notifiedTools.formIntersection(currentlyTripped)

        var newlyTripped: [ToolStatus] = []
        for tool in tools where tool.installed && tool.circuitOpen {
            if !notifiedTools.contains(tool.tool) {
                notifiedTools.insert(tool.tool)
                newlyTripped.append(tool)
            }
        }
        return newlyTripped
    }
}

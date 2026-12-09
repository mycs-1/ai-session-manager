import AppKit
import Darwin
import Foundation

private func printStderr(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

private func runCheckIPC(socketOverride: String?) -> Int32 {
    let socketPath = IPCClient.resolveSocketPath(override: socketOverride)
    let client = IPCClient(socketPath: socketPath, timeoutSec: 1.5)
    do {
        let status = try client.fetchStatus()
        var summary: [String: Any] = [
            "ok": true,
            "socketPath": socketPath,
            "mode": status.mode.rawValue,
            "header": status.mode.headerLabel,
            "hasCircuitOpen": status.hasCircuitOpen,
            "tools": status.sortedTools.map { [
                "tool": $0.tool,
                "installed": $0.installed,
                "circuitOpen": $0.circuitOpen,
                "statusLine": $0.statusLine,
            ] },
            "recentActions": status.recentActions.prefix(5).map(\.menuLine),
        ]
        if let orphanCount = status.orphanCount {
            summary["orphanCount"] = orphanCount
        }
        if let orphanBytes = status.orphanBytes {
            summary["orphanBytes"] = orphanBytes
        }
        let json = try JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys])
        if let output = String(data: json, encoding: .utf8) {
            print(output)
        }
        return 0
    } catch {
        printStderr("IPC check failed (\(socketPath)): \(error)")
        return 1
    }
}

private func runSmokeCheck() -> Int32 {
    func require(_ condition: Bool, _ message: String) -> Bool {
        if !condition {
            printStderr("Smoke check failed: \(message)")
        }
        return condition
    }

    // 1. Validate socket path resolution and oversized-path guard
    let envPath = IPCClient.resolveSocketPath(environment: ["AI_SM_SOCKET": "/tmp/custom.sock"])
    guard require(envPath == "/tmp/custom.sock", "AI_SM_SOCKET env override failed") else { return 1 }

    let fallbackPath = IPCClient.resolveSocketPath(environment: ["AI_SM_SOCKET": ""])
    guard require(fallbackPath == AppInfo.defaultSocketPath, "empty AI_SM_SOCKET should fall back to default") else { return 1 }

    let oversized = "/" + String(repeating: "a", count: 200) + ".sock"
    do {
        _ = try IPCClient(socketPath: oversized, timeoutSec: 0.2).fetchStatus()
        printStderr("Smoke check failed: oversized socket path should throw")
        return 1
    } catch IPCError.socketPathTooLong {
        // expected
    } catch {
        printStderr("Smoke check failed: unexpected error for oversized path: \(error)")
        return 1
    }

    // 2. Validate disconnected socket handling
    let missingSocket = "/tmp/ai-sm-missing-\(getpid()).sock"
    do {
        _ = try IPCClient(socketPath: missingSocket, timeoutSec: 0.3).fetchStatus()
        printStderr("Smoke check failed: missing socket should throw")
        return 1
    } catch IPCError.connectionFailed {
        // expected
    } catch {
        printStderr("Smoke check failed: unexpected error for missing socket: \(error)")
        return 1
    }

    // 3. End-to-end NDJSON roundtrip over temporary AF_UNIX socket for status, get_config, scan_legacy_orphans, trash_legacy_items
    let sockPath = "/tmp/ai-sm-smoke-\(getpid()).sock"
    Darwin.unlink(sockPath)
    defer { Darwin.unlink(sockPath) }

    let serverFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard require(serverFd >= 0, "failed to create smoke test server socket") else { return 1 }
    defer { Darwin.close(serverFd) }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(sockPath.utf8CString)
    withUnsafeMutableBytes(of: &addr.sun_path) { dst in
        pathBytes.withUnsafeBytes { src in dst.copyBytes(from: src) }
    }
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

    let bindRc = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            Darwin.bind(serverFd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard require(bindRc == 0 && Darwin.listen(serverFd, 8) == 0, "failed to bind/listen on smoke test socket") else {
        return 1
    }

    let sampleStatusResponse = """
    {"ok":true,"data":{"mode":"enforce","pid":42,"uptimeSec":12,"dataDir":"/tmp/data","archiveDir":"/tmp/archive","logPath":"/tmp/logs/daemon.log","orphanCount":2,"orphanBytes":204800,"tools":[{"tool":"dsh","installed":false,"version":null,"circuitOpen":false,"circuitReason":null,"managedCount":0,"legacyCount":0,"activeCount":0,"archivedCount":0},{"tool":"codex","installed":true,"version":"0.174.0","circuitOpen":false,"circuitReason":null,"managedCount":3,"legacyCount":1710,"activeCount":3,"archivedCount":1},{"tool":"antigravity","installed":true,"version":"2.39.0","circuitOpen":true,"circuitReason":"schema mismatch","managedCount":2,"legacyCount":5,"activeCount":2,"archivedCount":0}],"recentActions":[{"id":1,"actionType":"archive","tool":"codex","sessionId":"abcdef1234567890","sourcePath":"/tmp/report.md","targetPath":"/tmp/archive/report.md","status":"completed","createdAt":"2026-12-08T00:00:00Z"}]}}
    """ + "\n"

    let sampleConfigResponse = """
    {"ok":true,"data":{"configPath":"/tmp/config.json","config":{"mode":"enforce","globalSessionsDir":"/tmp/AI-Sessions","deleteCooldownSec":20,"maxHistoryVersions":5,"maxVersionFileSizeBytes":52428800,"protectedGlobs":["deliverables/**","assets/**"],"codex":{"autoPruneCleanWorktrees":true}}}}
    """ + "\n"

    let sampleOrphansResponse = """
    {"ok":true,"data":{"scannedAt":"2026-12-08T10:00:00Z","totalOrphans":2,"totalBytes":5120,"items":[{"tool":"antigravity","sessionId":"sess-orphan-1","title":"旧任务讨论","projectRoot":"/tmp/proj","lastModifiedAt":"2026-12-07T08:00:00Z","totalSizeBytes":4096,"highConfidenceCount":1,"mediumConfidenceCount":1,"files":[{"path":"/tmp/brain/sess-orphan-1","name":"sess-orphan-1","isDirectory":true,"sizeBytes":3072,"confidence":"high","kind":"session_data","reasonZh":"软件中已无此对话，但硬盘仍残留其专属资料夹","defaultSelected":true,"lastModifiedAt":"2026-12-07T08:00:00Z"},{"path":"/tmp/proj/draft.txt","name":"draft.txt","isDirectory":false,"sizeBytes":1024,"confidence":"medium","kind":"inferred_file","reasonZh":"对话记录显示曾新建此文件，未纳入 Git，且无其他对话引用","defaultSelected":false,"lastModifiedAt":"2026-12-07T08:00:00Z"}]},{"tool":"codex","sessionId":"second","title":"旧任务讨论","projectRoot":"/tmp/proj","lastModifiedAt":"2026-12-07T08:00:00Z","totalSizeBytes":1024,"highConfidenceCount":0,"mediumConfidenceCount":1,"files":[{"path":"/tmp/second.txt","name":"draft.txt","isDirectory":false,"sizeBytes":1024,"confidence":"medium","kind":"inferred_file","reasonZh":"对话记录显示曾新建此文件，未纳入 Git，且无其他对话引用","defaultSelected":false,"lastModifiedAt":"2026-12-07T08:00:00Z"}]}]}}
    """ + "\n"

    let sampleTrashResponse = """
    {"ok":true,"data":{"trashedCount":1,"freedBytes":3072,"actions":[{"id":9,"actionType":"trash","tool":"antigravity","sessionId":"sess-orphan-1","sourcePath":"/tmp/brain/sess-orphan-1","targetPath":"/tmp/Trash/sess-orphan-1","status":"completed","detailJson":null,"createdAt":"2026-12-08T10:01:00Z","revertedAt":null}],"skipped":[]}}
    """ + "\n"

    let sampleActionsResponse = """
    {"ok":true,"data":[{"id":9,"actionType":"trash","tool":"antigravity","sessionId":"sess-orphan-1","sourcePath":"/tmp/brain/sess-orphan-1","targetPath":"/tmp/Trash/sess-orphan-1","status":"completed","detailJson":null,"createdAt":"2026-12-08T10:01:00Z","revertedAt":null}]}
    """ + "\n"

    let serverReady = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var capturedRequests: [String] = []
    DispatchQueue.global(qos: .userInitiated).async {
        serverReady.signal()
        while true {
            let clientFd = Darwin.accept(serverFd, nil, nil)
            if clientFd < 0 { break }
            defer { Darwin.close(clientFd) }
            var buf = [UInt8](repeating: 0, count: 4096)
            let n = Darwin.read(clientFd, &buf, buf.count)
            guard n > 0 else { continue }
            let req = String(decoding: buf[0..<n], as: UTF8.self)
            lock.lock()
            capturedRequests.append(req)
            lock.unlock()

            let reply: String
            if req.contains("\"get_config\"") {
                reply = sampleConfigResponse
            } else if req.contains("\"scan_legacy_orphans\"") {
                reply = sampleOrphansResponse
            } else if req.contains("\"trash_legacy_items\"") {
                reply = sampleTrashResponse
            } else if req.contains("\"list_actions\"") {
                reply = sampleActionsResponse
            } else {
                reply = sampleStatusResponse
            }
            let respData = Data(reply.utf8)
            _ = respData.withUnsafeBytes { ptr in
                Darwin.write(clientFd, ptr.baseAddress, respData.count)
            }
        }
    }

    serverReady.wait()
    let client = IPCClient(socketPath: sockPath, timeoutSec: 1.5)

    // 3a. status
    let status: DaemonStatus
    do {
        status = try client.fetchStatus()
    } catch {
        printStderr("Smoke check failed: roundtrip fetchStatus failed: \(error)")
        return 1
    }
    guard require(status.mode == .enforce && status.mode.headerLabel == "自动清理：已开启", "mode header mismatch: \(status.mode.headerLabel)") else { return 1 }
    guard require(status.orphanCount == 2 && status.orphanBytes == 204800, "orphan summary mismatch") else { return 1 }

    let tools = status.sortedTools
    guard require(tools.count == 3, "expected 3 tools") else { return 1 }
    guard require(tools[0].statusLine == "Codex · 正常（追踪中 3 · 旧对话 1710）", "codex line: \(tools[0].statusLine)") else { return 1 }
    guard require(tools[1].statusLine == "Antigravity · 检测到软件更新，已暂停保护", "antigravity line: \(tools[1].statusLine)") else { return 1 }
    guard require(tools[2].statusLine == "DSH · 未安装", "dsh line: \(tools[2].statusLine)") else { return 1 }
    guard require(status.recentActions.first?.menuLine == "自动归档 · Codex · report.md", "recent action line: \(status.recentActions.first?.menuLine ?? "")") else { return 1 }

    // 3b. get_config
    do {
        let cfgResp = try client.getConfig()
        guard require(cfgResp.config.deleteCooldownSec == 20 && cfgResp.config.maxHistoryVersions == 5, "config values mismatch") else { return 1 }
        guard require(cfgResp.config.codex.autoPruneCleanWorktrees == true, "codex setting mismatch") else { return 1 }
    } catch {
        printStderr("Smoke check failed: getConfig failed: \(error)")
        return 1
    }

    // 3c. scan_legacy_orphans
    do {
        let scan = try client.scanLegacyOrphans(refresh: true)
        guard require(scan.totalOrphans == 2 && scan.items.count == 2, "orphan scan count mismatch") else { return 1 }
        let files = scan.items[0].files
        guard require(files.count == 2, "expected 2 orphan files") else { return 1 }
        guard require(files[0].confidence == .high && files[0].defaultSelected == true, "high confidence default selection mismatch") else { return 1 }
        guard require(files[1].confidence == .medium && files[1].defaultSelected == false, "medium confidence default selection must be false") else { return 1 }
    } catch {
        printStderr("Smoke check failed: scanLegacyOrphans failed: \(error)")
        return 1
    }

    // 3d. trash_legacy_items
    do {
        let trashResp = try client.trashLegacyItems(selections: [
            TrashLegacySelection(tool: "antigravity", sessionId: "sess-orphan-1", paths: ["/tmp/brain/sess-orphan-1"]),
        ])
        guard require(trashResp.trashedCount == 1 && trashResp.freedBytes == 3072, "trash response mismatch") else { return 1 }
        guard require(trashResp.actions.first?.canRestore == true, "trashed action should be restorable") else { return 1 }
    } catch {
        printStderr("Smoke check failed: trashLegacyItems failed: \(error)")
        return 1
    }

    // 3e. AppStore regression: trashSelectedOrphans must preserve its success banner across trailing refresh
    var storeTrashBannerPreserved = false
    var storeManualRefreshClearsBanner = false
    var selectionChecksPassed = false
    var interactionsPassed = false
    var storeCheckDone = false
    Task { @MainActor in
        let store = AppStore(ipcClient: IPCClient(socketPath: sockPath, timeoutSec: 1.5))
        await store.loadOrphans(refresh: true)
        defer { storeCheckDone = true }
        guard store.filteredOrphans.count == 2, let first = store.filteredOrphans.first,
              store.visibleSelectedOrphanSummary.conversationCount == 0, store.selectedOrphanKeys.isEmpty else { return }
        store.toggleOrphanConversation(first)
        guard store.visibleSelectedOrphanSummary.conversationCount == 1,
              store.visibleSelectedOrphanSummary.fileCount == 1, !store.areAllVisibleOrphansChecked else { return }
        await store.trashSelectedOrphans()
        if let banner = store.orphanFeedback, !banner.isError, banner.text.contains("已将 1 项移入系统废纸篓") {
            storeTrashBannerPreserved = true
        }
        await store.loadOrphans(refresh: true)
        storeManualRefreshClearsBanner = (store.orphanFeedback == nil)
        store.toggleSelectAllVisibleOrphans()
        guard store.areAllVisibleOrphansChecked, store.visibleSelectedOrphanSummary.fileCount == 2 else { return }
        store.orphanToolFilter = .codex
        store.toggleSelectAllVisibleOrphans()
        guard store.visibleSelectedOrphanSummary.fileCount == 0, store.isOrphanConversationChecked(first) else { return }
        store.orphanToolFilter = .all
        store.toggleSelectAllVisibleOrphans()
        store.toggleSelectAllVisibleOrphans()
        selectionChecksPassed = !store.areAllVisibleOrphansChecked && store.selectedOrphanKeys.isEmpty
        store.selectedTab = .settings
        await store.refreshCurrentTab()
        guard store.config?.deleteCooldownSec == 20 else { return }
        store.draftDeleteCooldownSec = 37
        await store.loadConfig()
        guard store.isSettingsDirty, store.draftDeleteCooldownSec == 37 else { return }
        store.selectedSessionId = "missing"
        let sample = #"{"tool":"codex","sessionId":"one","managementState":"managed","lifecycleState":"active","isRunning":false,"createdAt":"","lastSeenAt":"","updatedAt":""}"#
        guard let session = try? JSONDecoder().decode(SessionItem.self, from: Data(sample.utf8)) else { return }
        store.sessions = [session]
        guard store.selectedSessionId == session.id else { return }
        store.sessionSearchText = "missing"
        guard store.selectedSessionId == nil else { return }
        store.sessionStatusFilter = .trashed
        guard store.sessionStatusFilter == .all else { return }
        let confirmation = OrphansView.confirmationText((1, 1, 512, []))
        guard confirmation.contains(Formatters.formatBytes(512)), !confirmation.contains("MB") else { return }
        store.isClearingActions = true
        await store.clearActions()
        guard store.isClearingActions, store.actionFeedback == nil else { return }
        store.isClearingActions = false
        interactionsPassed = true
    }
    let storeDeadline = Date().addingTimeInterval(3.0)
    while !storeCheckDone && Date() < storeDeadline {
        RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    guard require(storeCheckDone, "AppStore trash regression timed out") else { return 1 }
    guard require(storeTrashBannerPreserved, "trashSelectedOrphans lost its success banner after refresh") else { return 1 }
    guard require(storeManualRefreshClearsBanner, "manual refresh should still clear stale orphan feedback") else { return 1 }

    lock.lock()
    let trashRequests = capturedRequests.compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
        .filter { $0["cmd"] as? String == "trash_legacy_items" }
    let reqCount = capturedRequests.count
    lock.unlock()
    guard require(selectionChecksPassed && trashRequests.count == 2, "conversation selection mismatch"),
          let selections = trashRequests.last?["selections"] as? [[String: Any]], selections.count == 1,
          selections[0]["tool"] as? String == "antigravity", selections[0]["sessionId"] as? String == "sess-orphan-1",
          selections[0]["paths"] as? [String] == ["/tmp/brain/sess-orphan-1"] else {
        printStderr("Smoke check failed: unexpected trash selection")
        return 1
    }
    guard require(interactionsPassed, "interaction checks failed") else { return 1 }
    print("interaction checks ok")
    print("orphan selection ok")
    guard require(reqCount >= 9, "expected >=9 captured IPC requests, got \(reqCount)") else { return 1 }

    // 4. Validate zero technical jargon in visible user-facing labels
    let forbiddenJargon = ["enforce", "dry run", "paused", "受管", "schema", "熔断", "legacy", "worktree", "ipc", "daemon", "sqlite", "glob", "守护进程"]
    var uiLabels: [String] = []
    for mode in RunMode.allCases {
        uiLabels.append(contentsOf: [mode.headerLabel, mode.menuTitle, mode.segmentTitle])
    }
    for tab in SidebarTab.allCases {
        uiLabels.append(tab.title)
    }
    uiLabels.append(contentsOf: [OrphanConfidence.high.label, OrphanConfidence.medium.label])
    for t in tools {
        uiLabels.append(contentsOf: [t.statusLine, t.countsSummary])
    }
    for act in ["archive", "restore_archive", "trash", "restore_trash", "prune_version", "restore_version", "dry_run_plan", "worktree_advisory", "worktree_prune"] {
        uiLabels.append(Formatters.actionLabel(act))
    }
    for st in ["completed", "reverted", "planned", "skipped", "failed"] {
        uiLabels.append(Formatters.actionStatusLabel(st))
    }
    uiLabels.append(contentsOf: [
        IPCError.connectionFailed(0).userMessage,
        IPCError.timeout.userMessage,
        IPCError.remoteError("x").userMessage,
    ])
    for label in uiLabels {
        let lower = label.lowercased()
        for word in forbiddenJargon {
            guard require(!lower.contains(word), "forbidden jargon '\(word)' leaked in UI string: \(label)") else { return 1 }
        }
    }

    // 5. Validate circuit-trip once-per-trip tracker
    var tracker = CircuitTripTracker()
    let firstTrip = tracker.update(tools: tools)
    guard require(firstTrip.map(\.tool) == ["antigravity"], "expected first trip for antigravity") else { return 1 }
    let repeatTrip = tracker.update(tools: tools)
    guard require(repeatTrip.isEmpty, "repeat trip should be suppressed") else { return 1 }

    let recoveredTools = tools.map {
        ToolStatus(
            tool: $0.tool,
            installed: $0.installed,
            version: $0.version,
            circuitOpen: false,
            circuitReason: nil,
            managedCount: $0.managedCount,
            legacyCount: $0.legacyCount,
            activeCount: $0.activeCount,
            archivedCount: $0.archivedCount
        )
    }
    _ = tracker.update(tools: recoveredTools)
    let secondTrip = tracker.update(tools: tools)
    guard require(secondTrip.map(\.tool) == ["antigravity"], "should notify again after recovery and re-trip") else { return 1 }

    print("smoke-check ok (version \(AppInfo.version))")
    return 0
}

// MARK: - Entry Point

let args = Array(CommandLine.arguments.dropFirst())
if args.contains("--version") {
    print("ai-session-manager-menubar \(AppInfo.version)")
    exit(0)
}
if args.contains("--smoke-check") {
    exit(runSmokeCheck())
}
if let idx = args.firstIndex(of: "--check-ipc") {
    var socketOverride: String?
    if let sockFlagIdx = args.firstIndex(of: "--socket"), sockFlagIdx + 1 < args.count {
        socketOverride = args[sockFlagIdx + 1]
    } else if idx + 1 < args.count, !args[idx + 1].hasPrefix("-") {
        socketOverride = args[idx + 1]
    }
    exit(runCheckIPC(socketOverride: socketOverride))
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    if let icon = Bundle.main.image(forResource: "AppIcon") {
        app.applicationIconImage = icon
    }
    app.setActivationPolicy(.accessory)
    let controller = MenuBarController()
    app.delegate = controller
    app.run()
}

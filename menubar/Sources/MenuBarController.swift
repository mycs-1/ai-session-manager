import AppKit
import Foundation
import SwiftUI

@MainActor
final class MenuBarController: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    private let store: AppStore
    private var statusItem: NSStatusItem!
    private let menu = NSMenu()
    private var pollTimer: DispatchSourceTimer?
    private var mainWindow: NSWindow?

    private var tripTracker = CircuitTripTracker()
    private var isMenuOpen = false
    private var needsMenuRebuildAfterClose = false

    init(ipcClient: IPCClient = IPCClient()) {
        self.store = AppStore(ipcClient: ipcClient)
        super.init()
        self.store.onStatusApplied = { [weak self] status in
            self?.handleStatusApplied(status)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installStandardMainMenu()

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        menu.autoenablesItems = false
        menu.delegate = self
        statusItem.menu = menu

        updateStatusIcon()
        rebuildMenu()
        Task {
            await store.refreshStatus()
            if !store.isConnected || CommandLine.arguments.contains("--overview") { openMainWindow(tab: .overview) }
            startPolling()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.cancel()
        pollTimer = nil
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openMainWindow()
        return true
    }

    // MARK: - Window Lifecycle (LSUIElement <-> Regular)

    func openMainWindow(tab: SidebarTab? = nil) {
        let sameTab = mainWindow != nil && tab == store.selectedTab
        if let tab {
            store.selectedTab = tab
        }

        if mainWindow == nil {
            let hostingController = NSHostingController(rootView: MainWindowView(store: store))
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1040, height: 680),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            window.minSize = NSSize(width: 880, height: 560)
            window.titlebarAppearsTransparent = true
            window.isMovableByWindowBackground = true
            window.titleVisibility = .hidden
            window.backgroundColor = NSColor(Theme.bgPrimary)
            window.title = AppInfo.name
            window.isReleasedWhenClosed = false
            window.delegate = self
            window.contentViewController = hostingController
            window.setContentSize(NSSize(width: 1040, height: 680))
            window.center()
            mainWindow = window
        }

        NSApp.setActivationPolicy(.regular)
        if let icon = Bundle.main.image(forResource: "AppIcon") {
            NSApp.applicationIconImage = icon
        }
        if let window = mainWindow, window.isMiniaturized { window.deminiaturize(nil) }
        mainWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        Task {
            await store.refreshStatus()
            if sameTab && tab == store.selectedTab {
                await store.refreshCurrentTab()
            }
        }
    }

    func windowWillClose(_ notification: Notification) {
        guard let closedWindow = notification.object as? NSWindow, closedWindow === mainWindow else {
            return
        }
        NSApp.setActivationPolicy(.accessory)
    }

    private func installStandardMainMenu() {
        let appMenuRoot = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "打开管理窗口…", action: #selector(handleOpenMainWindow), keyEquivalent: "o")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出菜单栏", action: #selector(handleQuit), keyEquivalent: "q")
        for item in appMenu.items where item.action != nil {
            item.target = self
        }
        appMenuRoot.submenu = appMenu

        let editMenuRoot = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuRoot.submenu = editMenu

        let windowMenuRoot = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenuRoot.submenu = windowMenu

        let rootMenu = NSMenu()
        rootMenu.addItem(appMenuRoot)
        rootMenu.addItem(editMenuRoot)
        let viewRoot = NSMenuItem()
        let viewMenu = NSMenu(title: "视图")
        for (index, tab) in SidebarTab.allCases.enumerated() {
            let item = viewMenu.addItem(withTitle: tab.title, action: #selector(openTab(_:)), keyEquivalent: String(index + 1))
            item.representedObject = tab.rawValue
            item.target = self
        }
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "刷新当前页面", action: #selector(refreshPage), keyEquivalent: "r").target = self
        viewRoot.submenu = viewMenu
        rootMenu.addItem(viewRoot)
        rootMenu.addItem(windowMenuRoot)
        NSApp.mainMenu = rootMenu
    }

    // MARK: - NSMenuDelegate

    func menuWillOpen(_ menu: NSMenu) {
        isMenuOpen = true
        rebuildMenu()
        Task { await store.refreshStatus() }
    }

    func menuDidClose(_ menu: NSMenu) {
        isMenuOpen = false
        if needsMenuRebuildAfterClose {
            needsMenuRebuildAfterClose = false
            rebuildMenu()
        }
    }

    // MARK: - Polling

    private func startPolling() {
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 5.0, repeating: 5.0, leeway: .milliseconds(400))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            Task { @MainActor in
                await self.store.refreshStatus()
            }
        }
        timer.resume()
        pollTimer = timer
    }

    private func handleStatusApplied(_ status: DaemonStatus?) {
        if let status {
            let newlyTripped = tripTracker.update(tools: status.sortedTools)
            for tool in newlyTripped {
                sendProtectionPauseNotification(for: tool)
            }
        }

        updateStatusIcon()
        if isMenuOpen {
            needsMenuRebuildAfterClose = true
        } else {
            rebuildMenu()
        }
    }

    // MARK: - Status Icon

    private func updateStatusIcon() {
        guard let button = statusItem?.button else { return }

        let symbolName: String
        let accessibilityDesc: String
        let dimmed: Bool

        if let status = store.status {
            if status.hasCircuitOpen {
                symbolName = "exclamationmark.triangle.fill"
                accessibilityDesc = "\(AppInfo.displayName) · 检测到软件更新，已自动暂停防误删"
                dimmed = false
            } else {
                switch status.mode {
                case .enforce:
                    symbolName = "archivebox.fill"
                    accessibilityDesc = "\(AppInfo.displayName) · 自动清理：已开启"
                    dimmed = false
                case .dryRun:
                    symbolName = "archivebox"
                    accessibilityDesc = "\(AppInfo.displayName) · 只检查不删除"
                    dimmed = false
                case .paused:
                    symbolName = "pause.circle"
                    accessibilityDesc = "\(AppInfo.displayName) · 已暂停"
                    dimmed = false
                }
            }
        } else {
            symbolName = "archivebox"
            accessibilityDesc = "\(AppInfo.displayName) · 后台服务未启动"
            dimmed = true
        }

        let config = NSImage.SymbolConfiguration(pointSize: 14, weight: .medium)
        if let image = NSImage(systemSymbolName: symbolName, accessibilityDescription: accessibilityDesc)?
            .withSymbolConfiguration(config)
        {
            image.isTemplate = true
            button.image = image
            button.title = ""
        } else {
            button.image = nil
            button.title = store.status?.hasCircuitOpen == true ? "⚠︎" : "AI"
        }

        button.appearsDisabled = dimmed
        button.toolTip = accessibilityDesc
    }

    // MARK: - Menu Construction (Zero Jargon)

    private func rebuildMenu() {
        menu.removeAllItems()

        let currentStatus = store.status
        let connected = currentStatus != nil

        // 1. Header status line
        let headerTitle = currentStatus?.mode.headerLabel ?? "后台服务未启动"
        let headerItem = NSMenuItem(title: headerTitle, action: nil, keyEquivalent: "")
        headerItem.isEnabled = false
        if currentStatus?.hasCircuitOpen == true,
           let warnIcon = NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: "已暂停保护")
        {
            warnIcon.isTemplate = true
            headerItem.image = warnIcon
        }
        menu.addItem(headerItem)

        // 2. Primary action: Open Management Window (⌘O)
        let openWindowItem = NSMenuItem(
            title: "打开管理窗口…",
            action: #selector(handleOpenMainWindow),
            keyEquivalent: "o"
        )
        openWindowItem.target = self
        if let icon = NSImage(systemSymbolName: "macwindow", accessibilityDescription: nil) {
            icon.isTemplate = true
            openWindowItem.image = icon
        }
        menu.addItem(openWindowItem)

        // 3. Per-tool single-line status, update-pause recovery, and orphan cleanup shortcut
        if let status = currentStatus {
            let tools = status.sortedTools
            let orphanCount = store.effectiveOrphanCount
            let orphanBytes = store.effectiveOrphanBytes

            if !tools.isEmpty || orphanCount > 0 {
                menu.addItem(.separator())
            }

            for tool in tools {
                let toolItem = NSMenuItem(title: tool.statusLine, action: nil, keyEquivalent: "")
                toolItem.isEnabled = false
                if tool.installed && tool.circuitOpen,
                   let icon = NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: "已暂停保护")
                {
                    icon.isTemplate = true
                    toolItem.image = icon
                }
                menu.addItem(toolItem)

                if tool.installed && tool.circuitOpen {
                    let recoverItem = NSMenuItem(
                        title: "恢复 \(tool.displayName) 自动清理",
                        action: #selector(handleResetProtectionPause(_:)),
                        keyEquivalent: ""
                    )
                    recoverItem.target = self
                    recoverItem.representedObject = tool
                    if let icon = NSImage(systemSymbolName: "arrow.counterclockwise", accessibilityDescription: nil) {
                        icon.isTemplate = true
                        recoverItem.image = icon
                    }
                    menu.addItem(recoverItem)
                }
            }

            if orphanCount > 0 {
                let sizePart = orphanBytes > 0 ? "（约 \(Formatters.formatBytes(orphanBytes))）" : ""
                let orphanTitle = "发现 \(orphanCount) 个已删对话残留\(sizePart) → 去清理"
                let orphanItem = NSMenuItem(
                    title: orphanTitle,
                    action: #selector(handleOpenOrphansTab),
                    keyEquivalent: ""
                )
                orphanItem.target = self
                if let icon = NSImage(systemSymbolName: "trash", accessibilityDescription: nil) {
                    icon.isTemplate = true
                    orphanItem.image = icon
                }
                menu.addItem(orphanItem)
            }
        }

        // 4. Mode switcher (native checkmarks)
        menu.addItem(.separator())
        let activeMode = store.activeMode
        for mode in RunMode.allCases {
            let item = NSMenuItem(title: mode.menuTitle, action: #selector(handleSelectMode(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = mode.rawValue
            item.state = (connected && activeMode == mode) ? .on : .off
            item.isEnabled = connected
            menu.addItem(item)
        }

        // 5. Scan now & recent actions submenu
        let scanTitle = store.isScanning ? "正在扫描检查…" : "立即扫描检查"
        let scanItem = NSMenuItem(title: scanTitle, action: #selector(handleScanNow), keyEquivalent: "")
        scanItem.target = self
        scanItem.isEnabled = connected && !store.isScanning
        menu.addItem(scanItem)

        let recentParent = NSMenuItem(title: "最近清理记录", action: nil, keyEquivalent: "")
        let recentSubmenu = NSMenu(title: "最近清理记录")
        recentSubmenu.autoenablesItems = false
        let actions = Array((currentStatus?.recentActions ?? []).prefix(5))
        if actions.isEmpty {
            let emptyItem = NSMenuItem(title: "暂无清理记录", action: nil, keyEquivalent: "")
            emptyItem.isEnabled = false
            recentSubmenu.addItem(emptyItem)
        } else {
            for action in actions {
                let item = NSMenuItem(
                    title: action.menuLine,
                    action: #selector(handleOpenActionsTab),
                    keyEquivalent: ""
                )
                item.target = self
                item.isEnabled = true
                recentSubmenu.addItem(item)
            }
        }
        recentParent.submenu = recentSubmenu
        menu.addItem(recentParent)

        // 6. Quick Finder actions
        menu.addItem(.separator())
        let openSessionsItem = NSMenuItem(title: "打开临时文件目录", action: #selector(handleOpenSessionsDir), keyEquivalent: "")
        openSessionsItem.target = self
        menu.addItem(openSessionsItem)

        let openLogsItem = NSMenuItem(title: "打开日志目录", action: #selector(handleOpenLogsDir), keyEquivalent: "")
        openLogsItem.target = self
        menu.addItem(openLogsItem)

        // 7. Quit menu bar
        menu.addItem(.separator())
        let quitItem = NSMenuItem(title: "退出菜单栏", action: #selector(handleQuit), keyEquivalent: "q")
        quitItem.target = self
        quitItem.toolTip = "仅退出顶部菜单栏图标，不影响后台自动清理服务"
        menu.addItem(quitItem)
    }

    // MARK: - Menu Actions

    @objc private func openTab(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let tab = SidebarTab(rawValue: raw) { openMainWindow(tab: tab) }
    }

    @objc private func refreshPage() { Task { await store.refreshCurrentTab() } }

    @objc private func handleOpenMainWindow() {
        openMainWindow()
    }

    @objc private func handleOpenOrphansTab() {
        openMainWindow(tab: .orphans)
    }

    @objc private func handleOpenActionsTab() {
        openMainWindow(tab: .actions)
    }

    @objc private func handleSelectMode(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let mode = RunMode(rawValue: raw)
        else { return }

        store.pendingMode = mode
        rebuildMenu()

        Task {
            await store.switchMode(mode)
            if let feedback = store.overviewFeedback, feedback.isError {
                self.presentActionError(title: "切换模式失败", detail: feedback.text)
            }
        }
    }

    @objc private func handleResetProtectionPause(_ sender: NSMenuItem) {
        guard let tool = sender.representedObject as? ToolStatus else { return }

        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "确认恢复 \(tool.displayName) 自动清理？"
        alert.informativeText = "检测到 \(tool.displayName) 软件更新，已自动暂停防误删。确认恢复后将重新开启监控。"
        alert.addButton(withTitle: "确认并恢复")
        alert.addButton(withTitle: "取消")

        guard alert.runModal() == .alertFirstButtonReturn else { return }

        Task {
            await store.resetProtectionPause(for: tool)
            if let feedback = store.overviewFeedback, feedback.isError {
                self.presentActionError(title: "恢复监控失败", detail: feedback.text)
            }
        }
    }

    @objc private func handleScanNow() {
        guard !store.isScanning else { return }
        Task {
            await store.scanNow()
            if let feedback = store.overviewFeedback, feedback.isError {
                self.presentActionError(title: "扫描检查失败", detail: feedback.text)
            }
        }
    }

    @objc private func handleOpenSessionsDir() {
        let dir = store.status?.archiveDir ?? AppInfo.defaultGlobalSessionsDir
        openDirectoryInFinder(dir.isEmpty ? AppInfo.defaultGlobalSessionsDir : dir)
    }

    @objc private func handleOpenLogsDir() {
        let dirPath: String
        if let logPath = store.status?.logPath, !logPath.isEmpty {
            let url = URL(fileURLWithPath: logPath)
            dirPath = url.hasDirectoryPath ? url.path : url.deletingLastPathComponent().path
        } else {
            dirPath = AppInfo.defaultLogsDir
        }
        openDirectoryInFinder(dirPath)
    }

    @objc private func handleQuit() {
        // Quitting the menu bar app intentionally leaves the background launchd service running.
        NSApplication.shared.terminate(nil)
    }

    private func openDirectoryInFinder(_ path: String) {
        let url = URL(fileURLWithPath: path, isDirectory: true)
        var isDir: ObjCBool = false
        if !FileManager.default.fileExists(atPath: path, isDirectory: &isDir) {
            try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }
        NSWorkspace.shared.open(url)
    }

    private func presentActionError(title: String, detail: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "好")
        alert.runModal()
    }

    // MARK: - macOS Notifications

    private func sendProtectionPauseNotification(for tool: ToolStatus) {
        let title = AppInfo.name
        let body = "检测到 \(tool.displayName) 软件更新，已自动暂停防误删。请在菜单栏确认并恢复。"
        DispatchQueue.global(qos: .utility).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            process.arguments = [
                "-e", "on run argv",
                "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
                "-e", "end run",
                "--", body, title,
            ]
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            try? process.run()
            process.waitUntilExit()
        }
    }
}

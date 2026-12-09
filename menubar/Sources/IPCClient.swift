import Darwin
import Foundation

enum IPCError: Error, CustomStringConvertible {
    case socketPathTooLong(String)
    case socketCreationFailed(Int32)
    case connectionFailed(Int32)
    case timeout
    case ioFailed(Int32)
    case emptyResponse
    case responseTooLarge
    case invalidJSON(String)
    case remoteError(String)

    /// CLI/headless diagnostic description (kept stable for integration checks).
    var description: String {
        switch self {
        case .socketPathTooLong(let path):
            return "Unix socket path exceeds platform limit: \(path)"
        case .socketCreationFailed(let code):
            return "Failed to create socket: \(String(cString: strerror(code)))"
        case .connectionFailed(let code):
            return "Daemon socket unavailable: \(String(cString: strerror(code)))"
        case .timeout:
            return "IPC request timed out"
        case .ioFailed(let code):
            return "Socket I/O error: \(String(cString: strerror(code)))"
        case .emptyResponse:
            return "Empty response from daemon"
        case .responseTooLarge:
            return "Daemon response exceeded safety limit"
        case .invalidJSON(let detail):
            return "Invalid IPC JSON: \(detail)"
        case .remoteError(let msg):
            return "Daemon error: \(msg)"
        }
    }

    /// Plain-Chinese user-facing explanation with zero technical jargon.
    var userMessage: String {
        switch self {
        case .connectionFailed, .socketCreationFailed, .socketPathTooLong:
            return "后台服务未启动或暂未响应，请稍后重试。"
        case .timeout:
            return "等待后台服务响应超时，请稍后再试。"
        case .ioFailed, .emptyResponse, .responseTooLarge, .invalidJSON:
            return "读取后台服务结果时出现异常，请重试。"
        case .remoteError:
            return "操作未能完成，请刷新列表后重试。"
        }
    }
}

final class IPCClient: @unchecked Sendable {
    let socketPath: String
    let timeoutSec: TimeInterval
    private let maxResponseBytes = 16 * 1024 * 1024

    static func resolveSocketPath(
        override: String? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> String {
        if let override, !override.isEmpty {
            return override
        }
        if let env = environment["AI_SM_SOCKET"], !env.isEmpty {
            return env
        }
        return AppInfo.defaultSocketPath
    }

    init(socketPath: String = IPCClient.resolveSocketPath(), timeoutSec: TimeInterval = 1.5) {
        self.socketPath = socketPath
        self.timeoutSec = timeoutSec
    }

    // MARK: - Status & Control

    func fetchStatus() throws -> DaemonStatus {
        try sendDecoded(payload: ["cmd": "status"], as: DaemonStatus.self, timeoutSec: timeoutSec)
    }

    func setMode(_ mode: RunMode) throws {
        try sendSimpleCommand(payload: ["cmd": "set_mode", "mode": mode.rawValue], timeoutSec: max(timeoutSec, 3.0))
    }

    func resetCircuit(tool: String) throws {
        try sendSimpleCommand(payload: ["cmd": "reset_circuit", "tool": tool], timeoutSec: max(timeoutSec, 3.0))
    }

    func scanNow(dryRun: Bool? = nil, tool: String? = nil) throws {
        var payload: [String: Any] = ["cmd": "scan_now"]
        if let dryRun { payload["dryRun"] = dryRun }
        if let tool { payload["tool"] = tool }
        try sendSimpleCommand(payload: payload, timeoutSec: max(timeoutSec, 15.0))
    }

    // MARK: - Sessions, Files, Versions, Actions

    func listSessions(tool: String? = nil, limit: Int? = nil) throws -> [SessionItem] {
        var payload: [String: Any] = ["cmd": "list_sessions"]
        if let limit { payload["limit"] = limit }
        if let tool { payload["tool"] = tool }
        return try sendDecoded(payload: payload, as: [SessionItem].self, timeoutSec: max(timeoutSec, 5.0))
    }

    func listFiles(tool: String, sessionId: String) throws -> [TrackedFileItem] {
        try sendDecoded(
            payload: ["cmd": "list_files", "tool": tool, "sessionId": sessionId],
            as: [TrackedFileItem].self,
            timeoutSec: max(timeoutSec, 5.0)
        )
    }

    func listVersions(fileId: Int) throws -> [FileVersionItem] {
        try sendDecoded(
            payload: ["cmd": "list_versions", "fileId": fileId],
            as: [FileVersionItem].self,
            timeoutSec: max(timeoutSec, 5.0)
        )
    }

    func clearActions(tool: String?) throws -> Int {
        struct Result: Decodable { let deletedCount: Int }
        var payload: [String: Any] = ["cmd": "clear_actions"]
        if let tool { payload["tool"] = tool }
        return try sendDecoded(payload: payload, as: Result.self, timeoutSec: max(timeoutSec, 5)).deletedCount
    }

    func listActions(tool: String? = nil, limit: Int = 100) throws -> [CleanupActionItem] {
        var payload: [String: Any] = ["cmd": "list_actions", "limit": limit]
        if let tool { payload["tool"] = tool }
        return try sendDecoded(payload: payload, as: [CleanupActionItem].self, timeoutSec: max(timeoutSec, 5.0))
    }

    func adoptAllSessions(tool: String?) throws -> AdoptAllResult {
        var payload: [String: Any] = ["cmd": "adopt_all"]
        if let tool { payload["tool"] = tool }
        return try sendDecoded(payload: payload, as: AdoptAllResult.self, timeoutSec: max(timeoutSec, 30))
    }

    func adoptSession(tool: String, sessionId: String, title: String? = nil) throws -> SessionItem {
        var payload: [String: Any] = [
            "cmd": "adopt",
            "tool": tool,
            "sessionId": sessionId,
        ]
        if let title, !title.isEmpty {
            payload["title"] = title
        }
        return try sendDecoded(payload: payload, as: SessionItem.self, timeoutSec: max(timeoutSec, 5.0))
    }

    func setFileProtection(path: String, isProtected: Bool, reason: String? = nil) throws -> TrackedFileItem {
        var payload: [String: Any] = [
            "cmd": "protect",
            "path": path,
            "protected": isProtected,
        ]
        if let reason, !reason.isEmpty {
            payload["reason"] = reason
        }
        return try sendDecoded(payload: payload, as: TrackedFileItem.self, timeoutSec: max(timeoutSec, 5.0))
    }

    func restore(target: String, targetType: String) throws -> RestoreOutcomeData {
        try sendDecoded(
            payload: ["cmd": "restore", "target": target, "targetType": targetType],
            as: RestoreOutcomeData.self,
            timeoutSec: max(timeoutSec, 15.0)
        )
    }

    // MARK: - Config

    func getConfig() throws -> ConfigResponseData {
        try sendDecoded(payload: ["cmd": "get_config"], as: ConfigResponseData.self, timeoutSec: max(timeoutSec, 3.0))
    }

    func updateConfig(patch: [String: Any]) throws -> ConfigResponseData {
        try sendDecoded(
            payload: ["cmd": "update_config", "patch": patch],
            as: ConfigResponseData.self,
            timeoutSec: max(timeoutSec, 5.0)
        )
    }

    // MARK: - Historical Orphan Comparison & Trashing

    func scanLegacyOrphans(tool: String? = nil, refresh: Bool = false) throws -> LegacyOrphanScanResult {
        var payload: [String: Any] = ["cmd": "scan_legacy_orphans", "refresh": refresh]
        if let tool { payload["tool"] = tool }
        return try sendDecoded(payload: payload, as: LegacyOrphanScanResult.self, timeoutSec: max(timeoutSec, 20.0))
    }

    func trashLegacyItems(selections: [TrashLegacySelection]) throws -> TrashLegacyResult {
        let payload: [String: Any] = [
            "cmd": "trash_legacy_items",
            "selections": selections.map(\.dictionary),
        ]
        return try sendDecoded(payload: payload, as: TrashLegacyResult.self, timeoutSec: max(timeoutSec, 20.0))
    }

    // MARK: - Low-level Transport

    private func sendDecoded<T: Decodable>(
        payload: [String: Any],
        as type: T.Type,
        timeoutSec: TimeInterval
    ) throws -> T {
        let line = try sendRequest(payload: payload, timeoutSec: timeoutSec)
        let envelope: IpcEnvelope<T>
        do {
            envelope = try JSONDecoder().decode(IpcEnvelope<T>.self, from: line)
        } catch {
            throw IPCError.invalidJSON(error.localizedDescription)
        }
        guard envelope.ok else {
            throw IPCError.remoteError(envelope.error ?? "unknown error")
        }
        guard let data = envelope.data else {
            throw IPCError.invalidJSON("missing data field in response")
        }
        return data
    }

    private func sendSimpleCommand(payload: [String: Any], timeoutSec: TimeInterval) throws {
        let line = try sendRequest(payload: payload, timeoutSec: timeoutSec)
        let response: GenericIpcResponse
        do {
            response = try JSONDecoder().decode(GenericIpcResponse.self, from: line)
        } catch {
            throw IPCError.invalidJSON(error.localizedDescription)
        }
        guard response.ok else {
            throw IPCError.remoteError(response.error ?? "unknown error")
        }
    }

    func sendRequest(payload: [String: Any], timeoutSec: TimeInterval? = nil) throws -> Data {
        guard JSONSerialization.isValidJSONObject(payload) else {
            throw IPCError.invalidJSON("invalid outgoing payload")
        }
        var requestData = try JSONSerialization.data(withJSONObject: payload, options: [])
        requestData.append(0x0A) // NDJSON newline terminator
        return try sendRawLine(requestData, timeoutSec: timeoutSec ?? self.timeoutSec)
    }

    private func sendRawLine(_ requestData: Data, timeoutSec: TimeInterval) throws -> Data {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathCString = Array(socketPath.utf8CString)
        let maxPathLen = MemoryLayout.size(ofValue: addr.sun_path)
        guard pathCString.count <= maxPathLen else {
            throw IPCError.socketPathTooLong(socketPath)
        }
        withUnsafeMutableBytes(of: &addr.sun_path) { dst in
            pathCString.withUnsafeBytes { src in
                dst.copyBytes(from: src)
            }
        }
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw IPCError.socketCreationFailed(errno)
        }
        defer { Darwin.close(fd) }

        // Prevent SIGPIPE from terminating the app if the background service closes abruptly.
        var noSigPipe: Int32 = 1
        _ = Darwin.setsockopt(
            fd,
            SOL_SOCKET,
            SO_NOSIGPIPE,
            &noSigPipe,
            socklen_t(MemoryLayout<Int32>.size)
        )

        let flags = Darwin.fcntl(fd, F_GETFL, 0)
        if flags >= 0 {
            _ = Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }

        let deadlineNs = DispatchTime.now().uptimeNanoseconds + UInt64(max(timeoutSec, 0.1) * 1_000_000_000)

        let connectResult: Int32 = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        if connectResult != 0 {
            let err = errno
            if err != EINPROGRESS {
                throw IPCError.connectionFailed(err)
            }
            try waitForSocket(fd: fd, events: Int16(POLLOUT), deadlineNs: deadlineNs)
            var soErr: Int32 = 0
            var len = socklen_t(MemoryLayout<Int32>.size)
            if Darwin.getsockopt(fd, SOL_SOCKET, SO_ERROR, &soErr, &len) != 0 {
                throw IPCError.connectionFailed(errno)
            }
            if soErr != 0 {
                throw IPCError.connectionFailed(soErr)
            }
        }

        // Write full NDJSON request line
        try requestData.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var totalWritten = 0
            while totalWritten < requestData.count {
                try waitForSocket(fd: fd, events: Int16(POLLOUT), deadlineNs: deadlineNs)
                let n = Darwin.write(fd, base.advanced(by: totalWritten), requestData.count - totalWritten)
                if n > 0 {
                    totalWritten += n
                } else if n < 0 {
                    let err = errno
                    if err == EINTR || err == EAGAIN || err == EWOULDBLOCK { continue }
                    throw IPCError.ioFailed(err)
                } else {
                    throw IPCError.ioFailed(EPIPE)
                }
            }
        }

        // Read single NDJSON response line up to '\n' or EOF
        var response = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            try waitForSocket(fd: fd, events: Int16(POLLIN), deadlineNs: deadlineNs)
            let n = Darwin.read(fd, &chunk, chunk.count)
            if n > 0 {
                if let nlIdx = chunk[0..<n].firstIndex(of: 0x0A) {
                    response.append(contentsOf: chunk[0..<nlIdx])
                    break
                }
                response.append(contentsOf: chunk[0..<n])
                if response.count > maxResponseBytes {
                    throw IPCError.responseTooLarge
                }
            } else if n == 0 {
                break
            } else {
                let err = errno
                if err == EINTR || err == EAGAIN || err == EWOULDBLOCK { continue }
                throw IPCError.ioFailed(err)
            }
        }

        // Trim optional trailing CR
        if response.last == 0x0D {
            response.removeLast()
        }
        guard !response.isEmpty else {
            throw IPCError.emptyResponse
        }
        return response
    }

    private func waitForSocket(fd: Int32, events: Int16, deadlineNs: UInt64) throws {
        while true {
            let now = DispatchTime.now().uptimeNanoseconds
            if now >= deadlineNs {
                throw IPCError.timeout
            }
            let remainingMs = max(1, Int32(min(UInt64(Int32.max), (deadlineNs - now + 999_999) / 1_000_000)))
            var pfd = pollfd(fd: fd, events: events, revents: 0)
            let rc = Darwin.poll(&pfd, 1, remainingMs)
            if rc > 0 {
                return
            }
            if rc == 0 {
                throw IPCError.timeout
            }
            let err = errno
            if err == EINTR { continue }
            throw IPCError.ioFailed(err)
        }
    }
}

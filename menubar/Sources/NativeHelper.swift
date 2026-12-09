import Foundation
import Darwin

func emit(_ object: [String: Any]) throws {
    var data = try JSONSerialization.data(withJSONObject: object)
    data.append(10)
    FileHandle.standardOutput.write(data)
}

do {
    switch CommandLine.arguments.dropFirst().first {
    case "flock-batch":
        var locked = [String]()
        while let path = readLine() {
            let fd = Darwin.open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
            guard fd >= 0 else {
                if errno != ENOENT { locked.append(path) }
                continue
            }
            if flock(fd, LOCK_SH | LOCK_NB) != 0 { locked.append(path) }
            close(fd)
        }
        try emit(["locked": locked])
    case "trash":
        guard let path = ProcessInfo.processInfo.environment["AI_SM_TRASH_SRC"] ?? CommandLine.arguments.dropFirst(2).first,
              !path.isEmpty else { exit(2) }
        var url: NSURL?
        try FileManager.default.trashItem(at: URL(fileURLWithPath: path), resultingItemURL: &url)
        guard let result = url?.path else { exit(3) }
        try emit(["trashedPath": result])
    default: exit(2)
    }
} catch {
    FileHandle.standardError.write(Data(error.localizedDescription.utf8))
    exit(1)
}

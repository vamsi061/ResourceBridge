import Darwin
import Foundation

public struct Job: Sendable {
    public var executable: String
    public var arguments: [String]
    /// Only for a user-reviewed Terminal command. Process always receives separate arguments.
    public var quotedForTerminal: String {
        ([executable] + arguments).map { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }.joined(
            separator: " ")
    }
    public init(_ executable: String, _ arguments: [String]) {
        self.executable = executable
        self.arguments = arguments
    }
}
public protocol CommandRunner {
    func run(_ job: Job, timeout: Double) async throws -> String
}

/// Keep the pipe drained even when the output cap is reached.
public final class Child: @unchecked Sendable {
    private let process = Process()
    private let lock = NSLock()
    private var cancelled = false
    public var pid:Int32? {process.isRunning ? process.processIdentifier:nil}
    public init() {}
    public func stop() {
        lock.lock()
        cancelled = true
        let pid = process.isRunning ? process.processIdentifier : 0
        lock.unlock()
        if pid > 0 {
            kill(pid, SIGTERM)
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) { [self] in
                if process.isRunning && process.processIdentifier == pid { kill(pid, SIGKILL) }
            }
        }
    }
    public func launch(_ job: Job, timeout: Double = 0, stream: @escaping @Sendable (String) -> Void = { _ in })
        async throws -> String
    {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                DispatchQueue.global(qos: .utility).async { [self] in
                    let pipe = Pipe()
                    process.executableURL = URL(fileURLWithPath: job.executable)
                    process.arguments = job.arguments
                    process.environment = ProcessInfo.processInfo.environment.filter {
                        ["PATH", "HOME", "USER", "LANG", "TMPDIR", "SSH_AUTH_SOCK"].contains($0.key)
                    }
                    process.standardInput = FileHandle.nullDevice
                    process.standardOutput = pipe
                    process.standardError = pipe
                    lock.lock()
                    do {
                        if cancelled { throw CancellationError() }
                        try process.run()
                        lock.unlock()
                    } catch {
                        lock.unlock()
                        continuation.resume(throwing: error)
                        return
                    }
                    if timeout > 0 {
                        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                            if self?.process.isRunning == true { self?.stop() }
                        }
                    }
                    var result = Data()
                    while true {
                        let chunk = pipe.fileHandleForReading.availableData
                        if chunk.isEmpty { break }
                        stream(String(decoding: chunk, as: UTF8.self))
                        result.append(chunk)
                        if result.count > 1_048_576 { result.removeFirst(result.count - 1_048_576) }
                    }
                    process.waitUntilExit()
                    let output = String(decoding: result, as: UTF8.self)
                    if process.terminationStatus == 0 {
                        continuation.resume(returning: output)
                    } else {
                        let messages = [
                            "host key verification failed":
                                "Host key is unverified or changed. Verify its fingerprint in Terminal first.",
                            "permission denied":
                                "SSH authentication failed. Check your agent, identity file and username.",
                            "address already in use": "Port in use. Select another port.",
                            "connection refused": "Connection refused. Check the host, port and RPC service.",
                            "protocol version": "RPC protocol mismatch. Match worker and coordinator builds.",
                            "failed to connect": "RPC connection failed. Check the worker and tunnel.",
                            "no such file": "Required file or binary was not found.",
                            "not found": "Command unavailable on this host.",
                            "invalid device": "Device unavailable. Refresh the RPC list.",
                            "out of memory": "Out of memory. Reduce context or adjust the split.",
                        ]
                        let reason = messages.first { output.localizedCaseInsensitiveContains($0.key) }?.value
                        continuation.resume(
                            throwing: Failure(
                                reason ?? "Process stopped or timed out (exit \(process.terminationStatus))."))
                    }
                }
            }
        } onCancel: {
            self.stop()
        }
    }
}
public struct SystemRunner: CommandRunner {
    public init() {}
    public func run(_ job: Job, timeout: Double = 15) async throws -> String {
        try await Child().launch(job, timeout: timeout)
    }
}
public enum Loopback {
    public static func available(_ port: Int = 0) throws -> Int {
        guard (0...65535).contains(port) else { throw Failure("Invalid port.") }
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure("No local socket available.") }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        var len = socklen_t(addr.sin_len)
        let ok = withUnsafeMutablePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, len) == 0 && getsockname(fd, $0, &len) == 0
            }
        }
        guard ok else { throw Failure("Port \(port) in use or unavailable.") }
        return Int(UInt16(bigEndian: addr.sin_port))
    }
}

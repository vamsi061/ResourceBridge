import Foundation

public struct Toolchain {
    public let cli: String?, server: String?, library: String?, rpc: String?, helper: String?
    public init(bin: String = "", helperPath: String? = nil) {
        let roots =
            bin.isEmpty
            ? [home.appending(path: "llama.cpp/build/bin").path, "/opt/homebrew/bin", "/usr/local/bin"] : [bin]
        func find(_ names: [String], executable: Bool = true) -> String? {
            for root in roots where root.hasPrefix("/") {
                for name in names {
                    let path = root + "/" + name
                    if executable
                        ? FileManager.default.isExecutableFile(atPath: path)
                        : FileManager.default.fileExists(atPath: path)
                    {
                        return path
                    }
                }
            }
            return nil
        }
        cli = find(["llama-cli"])
        server = find(["llama-server"])
        rpc = find(["ggml-rpc-server", "rpc-server"])
        library = find(["libllama-server-impl.dylib"], executable: false)
        let path = helperPath ?? Bundle.main.bundleURL.appending(path: "Contents/Helpers/BridgeServer").path
        helper = FileManager.default.isExecutableFile(atPath: path) ? path : nil
    }
    public var serverJob: Job? {
        if let server { return Job(server, []) }
        if let library, let helper { return Job(helper, [library]) }
        return nil
    }
    public func devices(ports: [Int], runner: any CommandRunner = SystemRunner()) async throws -> [Device] {
        guard let binary = cli ?? server else {
            throw Failure("Choose a llama.cpp build with llama-cli or llama-server in Settings.")
        }
        let args = try Device.rpcArguments(ports) + ["--list-devices"]
        let list = Device.parse(try await runner.run(Job(binary, args), timeout: 35))
        guard !list.isEmpty else { throw Failure("No devices reported. Check Metal and RPC build options.") }
        for port in ports where !list.contains(where: { $0.remote && $0.label == "127.0.0.1:\(port)" }) {
            throw Failure("RPC on port \(port) was not recognized. Check the tunnel and RPC protocol versions.")
        }
        return list
    }
}
public struct Device: Identifiable, Equatable {
    public let id: String, label: String, total: Double, free: Double
    public var remote: Bool { id.hasPrefix("RPC") }
    public static func rpcArguments(_ ports: [Int]) throws -> [String] {
        guard Set(ports).count == ports.count, ports.allSatisfy({ (1...65535).contains($0) }) else {
            throw Failure("Use distinct, valid loopback ports.")
        }
        return ports.isEmpty ? [] : ["--rpc", ports.map { "127.0.0.1:\($0)" }.joined(separator: ",")]
    }
    public static func parse(_ output: String) -> [Device] {
        output.split(whereSeparator: \.isNewline).compactMap { line in
            guard let m = line.firstMatch(of: #/^\s*([A-Za-z0-9_]+): (.+) \((\d+) MiB, (\d+) MiB free\)\s*$/#),
                let total = Double(m.3), let free = Double(m.4), total > 0, free <= total, total.isFinite
            else { return nil }
            return Device(id: String(m.1), label: String(m.2), total: total * MiB, free: free * MiB)
        }
    }
}
public struct Plan: Codable {
    public var context = 4096, layers = 99, port = 8080
    public var split = ""
    public var batch:Int?
    public init() {}
    public func ratios(count: Int) throws -> [Double] {
        if split.trimmingCharacters(in: .whitespaces).isEmpty { return [] }
        let fields = split.components(separatedBy: ",")
        let values = fields.compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        guard fields.count == count, values.count == count,
            values.allSatisfy({ $0.isFinite && $0 > 0 && $0 <= 100000 })
        else { throw Failure("Enter one positive split weight per selected device.") }
        return values
    }
    public func arguments(path: String, ports: [Int], devices: [Device], server: Bool = true) throws -> [String] {
        guard path.hasPrefix("/"), (128...1_048_576).contains(context), (0...999).contains(layers),
            (1024...65535).contains(port)
        else { throw Failure("Check model path, context (128–1048576), layer count and endpoint port.") }
        var args = try Device.rpcArguments(ports)
        if !ports.isEmpty {
            guard devices.contains(where: { !$0.remote }),
                ports.allSatisfy({ n in devices.contains { $0.remote && $0.label == "127.0.0.1:\(n)" } }),
                layers > 0
            else { throw Failure("Verify all RPC devices and enable at least one offloaded layer.") }
        }
        args += ["-m", path]
        let weights = try ratios(count: devices.count)
        if !devices.isEmpty {
            args += ["--device", devices.map(\.id).joined(separator: ","), "--split-mode", "layer"]
            if !weights.isEmpty { args += ["--tensor-split", weights.map { String($0) }.joined(separator: ",")] }
        }
        args += ["-ngl", String(layers), "-c", String(context), "-lv", "4"]
        if let batch {
            guard (1...8192).contains(batch) else{throw Failure("Batch size must be between 1 and 8192.")}
            args += ["-b",String(batch)]
        }
        if server {
            args += [
                "--host", "127.0.0.1", "--port", String(port), "--alias", "resourcebridge", "-np", "1",
                "--no-webui", "--cors-origins", "http://127.0.0.1:\(port)",
            ]
        }
        return args
    }
}

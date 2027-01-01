import CryptoKit
import Foundation

/// Copies network-backed GGUF files to a stable local cache before llama.cpp opens them.
public enum ModelCache {
    private struct Source {
        let url: URL
        let size: Int
        let modified: TimeInterval
    }

    private static var root: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appending(path: "ResourceBridge/Models", directoryHint: .isDirectory)
    }

    public static func isCached(path: String, expectedBytes: Double) -> Bool {
        guard let info = try? sourceInfo(path: path, expectedBytes: expectedBytes) else { return false }
        let folder = root.appending(path: info.key, directoryHint: .isDirectory)
        return info.sources.allSatisfy { source in
            let target = folder.appending(path: source.url.lastPathComponent)
            guard let attrs = try? FileManager.default.attributesOfItem(atPath: target.path),
                let size = attrs[.size] as? NSNumber
            else { return false }
            return size.intValue == source.size
        }
    }

    public static func prepare(
        path: String, expectedBytes: Double, progress: @escaping @Sendable (Double) -> Void
    ) throws -> String {
        let info = try sourceInfo(path: path, expectedBytes: expectedBytes)
        let folder = root.appending(path: info.key, directoryHint: .isDirectory)
        let fm = FileManager.default
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let total = max(1, info.sources.reduce(0) { $0 + $1.size })
        var complete = 0

        for source in info.sources {
            try Task.checkCancellation()
            let target = folder.appending(path: source.url.lastPathComponent)
            if fileSize(target) == source.size {
                complete += source.size
                progress(Double(complete) / Double(total))
                continue
            }

            let temporary = folder.appending(path: ".\(source.url.lastPathComponent).\(UUID().uuidString).partial")
            defer { try? fm.removeItem(at: temporary) }
            guard fm.createFile(atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600]),
                let input = try? FileHandle(forReadingFrom: source.url),
                let output = try? FileHandle(forWritingTo: temporary)
            else { throw Failure("Could not open model files for local staging.") }

            defer { try? input.close(); try? output.close() }
            var copied = 0
            while true {
                try Task.checkCancellation()
                guard let data = try input.read(upToCount: 4 * 1024 * 1024), !data.isEmpty else { break }
                try output.write(contentsOf: data)
                copied += data.count
                progress(Double(complete + copied) / Double(total))
            }
            try output.synchronize()
            let after = try sourceInfo(at: source.url)
            guard copied == source.size, after.size == source.size, after.modified == source.modified,
                fileSize(temporary) == source.size
            else { throw Failure("A model file changed during staging. Scan Models and try again.") }

            if fm.fileExists(atPath: target.path) { try fm.removeItem(at: target) }
            try fm.moveItem(at: temporary, to: target)
            complete += source.size
        }
        progress(1)
        return folder.appending(path: URL(fileURLWithPath: path).lastPathComponent).path
    }

    private static func sourceInfo(path: String, expectedBytes: Double) throws -> (sources: [Source], key: String) {
        let primary = URL(fileURLWithPath: path)
        var urls = [primary]
        if let match = primary.lastPathComponent.firstMatch(of: #/-(\d{5})-of-(\d{5})\.gguf$/#),
            match.1 == "00001", let count = Int(match.2), count > 1, count <= 512
        {
            let prefix = String(primary.lastPathComponent[..<match.range.lowerBound])
            urls = (1...count).map { index in
                primary.deletingLastPathComponent().appending(
                    path: prefix + String(format: "-%05d-of-%05d.gguf", index, count))
            }
        }

        let sources = try urls.map { try sourceInfo(at: $0) }
        let bytes = sources.reduce(0) { $0 + $1.size }
        guard abs(Double(bytes) - expectedBytes) < 1 else {
            throw Failure("Model files changed after the scan. Scan Models and try again.")
        }
        let manifest = sources.map { "\($0.url.path)\n\($0.size)\n\($0.modified)" }.joined(separator: "\n")
        let digest = SHA256.hash(data: Data(manifest.utf8)).map { String(format: "%02x", $0) }.joined()
        return (sources, digest)
    }

    private static func sourceInfo(at url: URL) throws -> Source {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        guard (attrs[.type] as? FileAttributeType) == .typeRegular,
            let size = attrs[.size] as? NSNumber, size.intValue > 0,
            let date = attrs[.modificationDate] as? Date
        else { throw Failure("A model file is unavailable or is not a regular file.") }
        return Source(url: url, size: size.intValue, modified: date.timeIntervalSince1970)
    }

    private static func fileSize(_ url: URL) -> Int? {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
            let size = attributes[.size] as? NSNumber
        else { return nil }
        return size.intValue
    }
}

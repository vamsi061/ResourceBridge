import Darwin
import Foundation

public struct LinkProposal: Equatable, Identifiable {
    public let link: URL, old: String, new: URL
    public var id: String { new.path }
}
public struct TeleDrive {
    public let mounts: URL, link: URL
    public init(root: URL = home) {
        mounts = root.appending(path: "Library/Caches/TDrive/mounts")
        link = root.appending(path: ".ollama-tdrive/models/blobs")
    }
    public struct Status {
        public let mounts: [URL], old: String?, broken: Bool, repairs: [LinkProposal], stagingBytes: Double?
    }
    private func verified(_ url: URL) -> Bool {
        var info = statfs()
        guard statfs(url.path, &info) == 0 else { return false }
        let root = withUnsafeBytes(of: info.f_mntonname) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let expected = url.deletingLastPathComponent().standardizedFileURL.path
        let real = url.resolvingSymlinksInPath().path
        return real == url.standardizedFileURL.path && (root == expected || root == real)
            && FileManager.default.isReadableFile(atPath: real)
    }
    /// Measured local staging footprint, excluding the mounted provider itself.
    private func stagingSize() -> Double? {
        let staging = mounts.deletingLastPathComponent().appending(path: "mount-staging")
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileAllocatedSizeKey, .isSymbolicLinkKey]
        var partial = false
        guard
            let items = FileManager.default.enumerator(
                at: staging, includingPropertiesForKeys: Array(keys),
                errorHandler: { _, _ in
                    partial = true
                    return false
                })
        else { return nil }
        var count = 0
        var bytes = 0.0
        for case let url as URL in items {
            count += 1
            guard count <= 10000, let values = try? url.resourceValues(forKeys: keys) else { return nil }
            if values.isRegularFile == true && values.isSymbolicLink != true {
                guard let size = values.fileAllocatedSize else { return nil }
                bytes += Double(size)
            }
        }
        return partial ? nil : bytes
    }
    public func inspect() -> Status {
        let fm = FileManager.default
        let paths = (try? fm.contentsOfDirectory(at: mounts, includingPropertiesForKeys: nil)) ?? []
        let active = paths.filter { $0.lastPathComponent.hasPrefix("mount-") }.map {
            $0.appending(path: "Mac", directoryHint: .isDirectory)
        }.filter(verified)
        let old = try? fm.destinationOfSymbolicLink(atPath: link.path)
        let broken = old != nil && !fm.fileExists(atPath: link.path)
        let proposals = active.compactMap { url -> LinkProposal? in
            guard broken, let old else { return nil }
            let target = url.appending(path: "ollama/models/blobs", directoryHint: .isDirectory)
            var dir: ObjCBool = false
            guard fm.fileExists(atPath: target.path, isDirectory: &dir), dir.boolValue,
                target.resolvingSymlinksInPath().path == target.path, fm.isReadableFile(atPath: target.path)
            else { return nil }
            return LinkProposal(link: link, old: old, new: target)
        }
        return Status(mounts: active, old: old, broken: broken, repairs: proposals, stagingBytes: stagingSize())
    }
    public func apply(_ proposal: LinkProposal) throws -> URL {
        guard inspect().repairs.contains(proposal) else {
            throw Failure("Mount or link changed. Refresh and review again.")
        }
        return try Self.exchange(proposal)
    }
    static func exchange(_ p: LinkProposal) throws -> URL {
        let fm = FileManager.default
        func destination(_ url: URL) -> String? { try? fm.destinationOfSymbolicLink(atPath: url.path) }
        guard destination(p.link) == p.old, !fm.fileExists(atPath: p.link.path), fm.fileExists(atPath: p.new.path)
        else { throw Failure("Expected a broken symbolic link and a reachable directory.") }
        let backup = p.link.deletingLastPathComponent().appending(path: ".blobs-backup-" + UUID().uuidString)
        try fm.createSymbolicLink(atPath: backup.path, withDestinationPath: p.new.path)
        guard destination(p.link) == p.old, renamex_np(backup.path, p.link.path, UInt32(RENAME_SWAP)) == 0 else {
            throw Failure("Atomic exchange unavailable. Original retained. Check \(backup.path).")
        }
        guard destination(backup) == p.old, destination(p.link) == p.new.path, fm.fileExists(atPath: p.link.path)
        else {
            if destination(p.link) == p.new.path && renamex_np(backup.path, p.link.path, UInt32(RENAME_SWAP)) == 0
            {
                throw Failure("Verification failed. Restored the previous link.")
            }
            throw Failure("Concurrent change. Inspect the link and backup at \(backup.path).")
        }
        return backup
    }
}

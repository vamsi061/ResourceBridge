import Darwin
import Foundation

public struct Volume: Identifiable {
    public var id: String { url.path }
    public let url: URL, name: String, fs: String, remote: Bool, tele: Bool, writable: Bool
    public let free: Double?, total: Double?
    public var used: Double? {
        if let total, let free { return max(0, total - free) }
        return nil
    }
    public init(url: URL, tele: Bool = false) {
        self.url = url
        self.tele = tele
        let v = try? url.resourceValues(forKeys: [.volumeNameKey, .volumeIsLocalKey, .volumeIsReadOnlyKey])
        name = tele ? "TDrive" : v?.volumeName ?? url.lastPathComponent
        var info = statfs()
        let ok = statfs(url.path, &info) == 0
        fs =
            ok
            ? withUnsafeBytes(of: info.f_fstypename) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
            : "Unknown"
        remote = tele || v?.volumeIsLocal == false || ["webdav", "smbfs", "nfs"].contains(fs)
        writable = v?.volumeIsReadOnly != true && FileManager.default.isWritableFile(atPath: url.path)
        let reliable = ok && !tele && fs != "webdav" && info.f_blocks > 0
        free = reliable ? Double(info.f_bavail) * Double(info.f_bsize) : nil
        total = reliable ? Double(info.f_blocks) * Double(info.f_bsize) : nil
    }
}
public protocol VolumeProvider { func volumes() -> [Volume] }
public struct MountedVolumes: VolumeProvider {
    public init() {}
    public func volumes() -> [Volume] {
        let paths =
            FileManager.default.mountedVolumeURLs(
                includingResourceValuesForKeys: nil, options: [.skipHiddenVolumes]) ?? []
        return
            ([URL(fileURLWithPath: "/")]
            + paths.filter { $0.path != "/" && !$0.path.hasPrefix("/System/Volumes/") }).map { Volume(url: $0) }
    }
}
public struct Transfer {
    public static func copy(_ source: URL, to folder: URL, progress: @Sendable (Double) -> Void) throws {
        let fm = FileManager.default
        let final = folder.appendingPathComponent(source.lastPathComponent)
        let part = folder.appendingPathComponent("." + source.lastPathComponent + ".resourcebridge-part")
        guard !fm.fileExists(atPath: final.path), source.standardizedFileURL != part.standardizedFileURL else {
            throw Failure("Destination already exists. Choose another directory.")
        }
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        var src = stat()
        guard fstat(input.fileDescriptor, &src) == 0, src.st_mode & S_IFMT == S_IFREG, src.st_size > 0 else {
            throw Failure("Only regular non-empty files can be copied.")
        }
        let fd = open(part.path, O_CREAT | O_RDWR | O_NOFOLLOW | O_NONBLOCK, 0o600)
        guard fd >= 0 else {
            throw Failure("Cannot open partial file. Check write permission and provider support.")
        }
        let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? output.close() }
        var before = stat()
        guard fstat(fd, &before) == 0, before.st_mode & S_IFMT == S_IFREG, before.st_nlink == 1,
            before.st_uid == getuid(),
            before.st_size <= src.st_size, flock(fd, LOCK_EX | LOCK_NB) == 0
        else {
            throw Failure("Cannot safely lock or resume this partial file. Provider may not support file locking.")
        }
        let remaining = Double(src.st_size - before.st_size)
        let volume = Volume(url: folder)
        if let free = volume.free, free < remaining { throw Failure("Insufficient destination space.") }
        if volume.remote || folder.path.contains("/TDrive/") {
            guard let free = Sample().diskFree, free > remaining + 256 * MiB else {
                throw Failure("Insufficient local staging space for this provider.")
            }
        }
        let step = 1024 * 1024
        var offset: Int64 = 0
        var last = Date.distantPast
        while offset < src.st_size {
            try Task.checkCancellation()
            let checking = offset < before.st_size
            let n = min(step, Int((checking ? before.st_size : src.st_size) - offset))
            guard let data = try input.read(upToCount: n), !data.isEmpty else {
                throw Failure("Source changed or became unavailable. Partial copy retained.")
            }
            if checking {
                guard try output.read(upToCount: data.count) == data else {
                    throw Failure("Partial copy differs from source. No data was overwritten.")
                }
            } else {
                try output.write(contentsOf: data)
            }
            offset += Int64(data.count)
            if Date().timeIntervalSince(last) > 0.12 {
                progress(Double(offset) / Double(src.st_size))
                last = Date()
            }
        }
        try output.synchronize()
        var after = stat()
        var check = stat()
        guard fstat(input.fileDescriptor, &after) == 0, after.st_size == src.st_size,
            after.st_mtimespec.tv_sec == src.st_mtimespec.tv_sec,
            after.st_mtimespec.tv_nsec == src.st_mtimespec.tv_nsec, lstat(part.path, &check) == 0,
            check.st_ino == before.st_ino, check.st_size == src.st_size,
            renamex_np(part.path, final.path, UInt32(RENAME_EXCL)) == 0
        else {
            throw Failure(
                "Could not verify or finalize the partial copy. Check for a changed source, existing target or unsupported atomic rename."
            )
        }
        progress(1)
    }
}

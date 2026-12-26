import Foundation
import SQLite3

public struct Failure: LocalizedError {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}

public let home = FileManager.default.homeDirectoryForCurrentUser
public let GiB = Double(1 << 30)
public let MiB = Double(1 << 20)
public func size(_ bytes: Double?, precision: Int = 1) -> String {
    guard let b = bytes, b.isFinite, b >= 0 else { return "Unknown" }
    let unit = b >= GiB ? GiB : b >= MiB ? MiB : 1024
    return (b / unit).formatted(.number.precision(.fractionLength(precision)))
        + (unit == GiB ? " GiB" : unit == MiB ? " MiB" : " KiB")
}

public final class Database {
    private var db: OpaquePointer?
    public init(folder: URL = home.appending(path: "Library/Application Support/ResourceBridge")) throws {
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard sqlite3_open(folder.appending(path: "settings.sqlite").path, &db) == SQLITE_OK,
            sqlite3_exec(
                db, "CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, body BLOB NOT NULL)", nil, nil,
                nil) == SQLITE_OK
        else { throw Failure("Cannot open local preferences.") }
    }
    deinit { sqlite3_close(db) }
    public func load<T: Decodable>(_ type: T.Type) throws -> T? {
        var s: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT body FROM settings WHERE id=1", -1, &s, nil) == SQLITE_OK else {
            throw Failure("Cannot load preferences.")
        }
        defer { sqlite3_finalize(s) }
        let status = sqlite3_step(s)
        if status == SQLITE_DONE { return nil }
        guard status == SQLITE_ROW, let p = sqlite3_column_blob(s, 0) else {
            throw Failure("Unreadable configuration.")
        }
        return try JSONDecoder().decode(type, from: Data(bytes: p, count: Int(sqlite3_column_bytes(s, 0))))
    }
    public func save<T: Encodable>(_ value: T) throws {
        let data = try JSONEncoder().encode(value)
        var s: OpaquePointer?
        guard sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO settings VALUES(1,?)", -1, &s, nil) == SQLITE_OK
        else { throw Failure("Cannot prepare preference update.") }
        defer { sqlite3_finalize(s) }
        let ok = data.withUnsafeBytes { buf in
            sqlite3_bind_blob(s, 1, buf.baseAddress, Int32(buf.count), nil) == SQLITE_OK
                && sqlite3_step(s) == SQLITE_DONE
        }
        if !ok { throw Failure("Cannot save preferences. Check available disk space.") }
    }
}

import Foundation

public struct Header {
    public var architecture: String?, quant: String?, context: Int?, kvBytes: Double?
    public var layers:Int?
    public var valid = false
    public init() {}
    public init(_ data: Data) {
        var pos = 0
        func number(_ n: Int) -> Int? {
            guard pos + n <= data.count else { return nil }
            defer { pos += n }
            var v: UInt64 = 0
            for i in 0..<n { v |= UInt64(data[pos + i]) << (8 * i) }
            return Int(exactly: v)
        }
        func string() -> String? {
            guard let len = number(8), len <= 65536, len <= data.count - pos else { return nil }
            defer { pos += len }
            return String(data: data[pos..<(pos + len)], encoding: .utf8)
        }
        guard number(4) == 0x4655_4747, let version = number(4), [2, 3].contains(version),
            let tensors = number(8), tensors > 0, tensors < 1_000_000, let pairs = number(8), pairs < 1_000_000
        else { return }
        valid = true
        var meta = [String: Int]()
        for _ in 0..<min(pairs, 512) {
            guard let key = string(), let type = number(4) else { break }
            if type == 8 {
                guard let s = string() else { break }
                if key == "general.architecture" { architecture = s }
            } else {
                guard let width = [0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8][type],
                    let v = number(width)
                else { break }
                meta[key] = v
            }
        }
        if let t = meta["general.file_type"] {
            quant =
                [
                    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K",
                    11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S",
                    17: "Q5_K_M", 18: "Q6_K", 22:"IQ3_XS",23:"IQ3_XXS", 26:"IQ3_S", 27:"IQ3_M", 32: "BF16",
                ][t]
        }
        if let arch = architecture {
            layers=meta[arch+".block_count"]
            context = meta[arch + ".context_length"]
            if let layers = meta[arch + ".block_count"], layers<100000,let emb = meta[arch + ".embedding_length"],
                let heads = meta[arch + ".attention.head_count"], heads > 0, emb >= heads, layers > 0
            {
                kvBytes =
                    4 * Double(layers) * Double(meta[arch+".attention.key_length"] ?? (emb / heads))
                    * Double(meta[arch + ".attention.head_count_kv"] ?? heads)
            }
        }
    }
}
public struct Model: Identifiable {
    public let name: String, path: String, location: String, bytes: Double
    public var header = Header()
    public var problem: String?
    public var remote = false, staging = false
    public var id: String { location + "|" + path + "|" + name }
    public var quant: String {
        if let q = header.quant { return q }
        return name.uppercased().firstMatch(of: #/(?:I?Q[1-8](?:_[A-Z0-9]+)*|BF16|F16|F32)/#).map { String($0.0) }
            ?? "Unknown"
    }
    public func estimate(context: Int, available: Double?, disk: Double?) -> Estimate {
        Estimate(
            weights: bytes, context: context, kvBytes: header.kvBytes, available: available,
            staging: staging ? bytes : 0, disk: disk)
    }
}
public struct Estimate {
    public let kv: Double, overhead: Double, needed: Double, staging: Double
    public let verdict: String
    public init(
        weights: Double, context: Int, kvBytes: Double?, available: Double?, staging: Double, disk: Double?
    ) {
        kv = Double(max(context, 0)) * (kvBytes ?? 256 * 1024)
        overhead = max(512 * MiB, weights * 0.12)
        needed = weights + kv + overhead
        self.staging = staging
        if staging > 0 && (disk ?? 0) < staging + 256 * MiB {
            verdict = "Check staging space"
        } else if let available {
            verdict = needed <= available ? "May fit" : "Insufficient headroom"
        } else {
            verdict = "Memory unknown"
        }
    }
}
public struct Catalog {
    public init() {}
    public func scan(roots: [URL], ollama: [URL]) -> [Model] {
        let fm = FileManager.default
        var models = [Model]()
        var seen = Set<String>()
        func inspect(_ file: URL, name: String, bytes: Double, location: String, staged: Bool) -> Model {
            var m = Model(name: name, path: file.path, location: location, bytes: bytes, staging: staged)
            if bytes < 24 {
                m.problem = "File incomplete"
            } else if !staged {
                if let h = try? FileHandle(forReadingFrom: file) {
                    defer { try? h.close() }
                    m.header = Header((try? h.read(upToCount: 65536)) ?? Data())
                    if !m.header.valid { m.problem = "Invalid GGUF header or no model tensors" }
                } else {
                    m.problem = "Cannot read weights"
                }
            }
            return m
        }
        for root in roots {
            guard
                let files = fm.enumerator(
                    at: root, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
                    options: [.skipsHiddenFiles, .skipsPackageDescendants])
            else { continue }
            let vol = Volume(url: root)
            var count = 0
            for case let u as URL in files {
                count += 1
                if count > 6000 || Task.isCancelled { break }
                if files.level > 5 {
                    files.skipDescendants()
                    continue
                }
                let name = u.lastPathComponent
                guard name.lowercased().hasSuffix(".gguf"), !name.hasPrefix("ggml-vocab-"),
                    let props = try? u.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
                    props.isRegularFile == true,
                    seen.insert(u.standardizedFileURL.path).inserted
                else { continue }
                var bytes = Double(props.fileSize ?? 0)
                var missing = false
                if let match = name.firstMatch(of: #/-(\d{5})-of-(\d{5})\.gguf$/#), let total = Int(match.2) {
                    guard match.1 == "00001" else { continue }
                    if total > 512 || total == 0 {
                        missing = true
                    } else if total > 1 {
                        for i in 2...total {
                            let part =
                                String(name[..<match.range.lowerBound])
                                + String(format: "-%05d-of-%05d.gguf", i, total)
                            let url = u.deletingLastPathComponent().appending(path: part)
                            if let n = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, n > 24 {
                                bytes += Double(n)
                            } else {
                                missing = true
                                break
                            }
                        }
                    }
                }
                let tdrive = u.path.contains("/TDrive/mounts/")
                var model = inspect(
                    u, name: name, bytes: bytes, location: tdrive ? "TDrive" : vol.name,
                    staged: tdrive || vol.remote)
                if missing { model.problem = "Missing or invalid split GGUF part" }
                models.append(model)
            }
        }
        for root in ollama {
            let base = root.appending(path: "manifests")
            guard
                let files = fm.enumerator(
                    at: base, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                    options: [.skipsHiddenFiles])
            else { continue }
            for case let u as URL in files.prefix(1500) {
                guard let props = try? u.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                    props.isRegularFile == true, (props.fileSize ?? 0) < 1_048_576,
                    let data = try? Data(contentsOf: u),
                    let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                    let layers = obj["layers"] as? [[String: Any]],
                    let layer = layers.first(where: {
                        $0["mediaType"] as? String == "application/vnd.ollama.image.model"
                    }),
                    let digest = layer["digest"] as? String, digest.wholeMatch(of: #/sha256:[a-f0-9]{64}/#) != nil,
                    let n = layer["size"] as? NSNumber
                else { continue }
                let blob = root.appending(path: "blobs/" + digest.replacingOccurrences(of: ":", with: "-"))
                let tdrive = root.path.localizedCaseInsensitiveContains("tdrive")
                let staged = tdrive || Volume(url: blob).remote
                let name = u.deletingLastPathComponent().lastPathComponent + ":" + u.lastPathComponent
                var m = inspect(
                    blob, name: name, bytes: n.doubleValue,
                    location: tdrive ? "Ollama · TDrive" : staged ? "Ollama · Network storage" : "Ollama",
                    staged: staged)
                if (try? blob.resourceValues(forKeys: [.fileSizeKey]).fileSize) != n.intValue {
                    m.problem = "Missing or incomplete Ollama blob"
                }
                if seen.insert(blob.resolvingSymlinksInPath().path + "#" + name).inserted { models.append(m) }
            }
        }
        return models.sorted { $0.name < $1.name }
    }
    public func remote(_ w: Worker, runner: any CommandRunner = SystemRunner()) async throws -> [Model] {
        let s = try await runner.run(w.job(.files), timeout: 30)
        return s.split(whereSeparator: \.isNewline).compactMap { line in
            let pair = line.split(separator: " ", maxSplits: 1)
            guard pair.count == 2, let n = Double(pair[0]), n > 0, n.isFinite,
                pair[1].lowercased().hasSuffix(".gguf"), !pair[1].contains("ggml-vocab-")
            else { return nil }
            let path = String(pair[1])
            return Model(
                name: path.components(separatedBy: CharacterSet(charactersIn: "/\\")).last ?? path, path: path,
                location: w.name, bytes: n, remote: true, staging: true)
        }
    }
}

import Foundation

/// Keep only structured, non-content events. Never expose raw server or SSH logs.
public struct Metrics {
    public private(set) var allocations = [String: Double]()
    public private(set) var events = [String]()
    public private(set) var speed: Double?
    public private(set) var context: Int?
    public private(set) var promptSpeed:Double?
    public private(set) var kvBuffers=[String:Double]()
    public private(set) var offload:String?
    public private(set) var generated=0.0
    public private(set) var seconds=0.0
    public var average:Double? {seconds>0 ? generated/seconds:nil}
    public var buffers:Double { allocations.values.reduce(0,+)+kvBuffers.values.reduce(0,+) }
    public var warnings:[String] {events.filter{$0.hasPrefix("Warning")}}
    private var remainder = ""
    public init() {}
    public mutating func accept(_ chunk: String) {
        let lines = (remainder + chunk).components(separatedBy: "\n")
        remainder = String((lines.last ?? "").suffix(2048))
        for line in lines.dropLast() {
            if let m=line.firstMatch(of:#/([A-Za-z0-9_]+(?:\[127\.0\.0\.1:\d+\])?)\s+KV buffer size\s*=\s*([\d.]+) MiB/#),let n=Double(m.2),n.isFinite{
                kvBuffers[String(m.1)]=n*MiB
            } else if let m=line.firstMatch(of:#/prompt eval time\s*=.+,\s*([\d.]+) tokens per second/#){
                promptSpeed=Double(m.1)
            } else if let m = line.firstMatch(
                of: #/([A-Za-z0-9_]+(?:\[127\.0\.0\.1:\d+\])?)\s+model buffer size\s*=\s*([\d.]+) MiB/#),
                let n = Double(m.2), n.isFinite
            {
                let key = String(m.1)
                allocations[key] = n * MiB
                events.append("Allocated \(m.2) MiB • \(key)")
            } else if let m = line.firstMatch(of: #/\|\s+eval time\s*=.+,\s*([\d.]+) tokens per second/#),
                let n = Double(m.1)
            {
                if let counts=line.firstMatch(of:#/eval time\s*=\s*([\d.]+) ms\s*\/\s*(\d+) (?:tokens|runs)/#),let ms=Double(counts.1),let count=Double(counts.2),ms>0{
                    seconds+=ms/1000;generated+=count
                }
                speed = n
                events.append("Generation • \(m.1) tokens/s")
            } else if let m = line.firstMatch(of: #/n_ctx_slot = (\d+)/#) {
                context = Int(m.1)
            } else if let m = line.firstMatch(of: #/offloaded (\d+)\/(\d+) layers/#) {
                offload="\(m.1) of \(m.2)"
                events.append("Offloaded \(m.1) of \(m.2) layers")
            } else if line.contains("loading model tensors") {
                events.append("Loading weights")
            } else if line.contains("model loaded") {
                events.append("Model loaded")
            } else if line.contains("listening on http://") {
                events.append("Listening on loopback")
            } else if line.contains("protocol version mismatch") {
                events.append("Warning • RPC protocol mismatch")
            }
            if line.contains("exceeds the training context") || line.contains("possible training context overflow"){events.append("Warning • Requested context exceeds training context")}
            if events.count > 80 { events.removeFirst() }
        }
    }
    public func verified(devices: [Device], tokens: Int) -> Bool {
        guard tokens > 0, devices.contains(where: \.remote), devices.contains(where: { !$0.remote }) else {
            return false
        }
        return devices.allSatisfy { d in
            allocations.contains { key, n in
                guard n > 0 else { return false }
                if d.remote { return key == "\(d.id)[\(d.label)]" || key == d.id }
                return key == d.id || key == d.id + "_Mapped"
            }
        }
    }
}
public struct Reply {
    public let text: String, input: Int, output: Int, seconds: Double
}

struct ResponsesEventStream {
    private var event = ""
    private var data = ""
    private(set) var text = ""
    private(set) var input = 0
    private(set) var output = 0
    private(set) var completed = false

    mutating func accept(_ line: String) throws -> String? {
        if line.isEmpty { return try consume() }
        if line.hasPrefix(":") { return nil }
        if line.hasPrefix("event:") {
            event = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
        } else if line.hasPrefix("data:") {
            if !data.isEmpty { data += "\n" }
            var value = String(line.dropFirst(5))
            if value.first == " " { value.removeFirst() }
            data += value
        }
        return nil
    }

    mutating func finish() throws -> String? { try consume() }

    private mutating func consume() throws -> String? {
        guard !data.isEmpty else { event = ""; return nil }
        let payload = data
        data = ""
        defer { event = "" }
        // [DONE] is an SSE control marker used by OpenAI-compatible servers, not JSON.
        if payload == "[DONE]" { return nil }
        guard let bytes = payload.data(using: .utf8),
            let json = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
        else { throw Failure("The server returned an unreadable streaming response.") }
        let kind = (json["type"] as? String) ?? event
        if kind == "response.output_text.delta", let delta = json["delta"] as? String {
            text += delta
            return delta
        } else if kind == "response.completed", let response = json["response"] as? [String: Any] {
            let usage = response["usage"] as? [String: Any] ?? [:]
            input = usage["input_tokens"] as? Int ?? 0
            output = usage["output_tokens"] as? Int ?? 0
            if text.isEmpty, let items = response["output"] as? [[String: Any]] {
                text = items.flatMap { ($0["content"] as? [[String: Any]]) ?? [] }
                    .compactMap { $0["text"] as? String }.joined()
            }
            completed = true
        } else if kind == "response.failed" || kind == "error" {
            throw Failure("The model could not complete the response. Check context length and server events.")
        }
        return nil
    }
}

public protocol InferenceBackend {
    func healthy(port: Int) async -> Bool
    func respond(
        port: Int, prompt: String, limit: Int, onText: (@Sendable (String) -> Void)?
    ) async throws -> Reply
}
private final class LocalOnly: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) { completionHandler(nil) }
}
public struct LocalServer: InferenceBackend {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.connectionProxyDictionary = [:]
        return URLSession(configuration: config, delegate: LocalOnly(), delegateQueue: nil)
    }()
    public init() {}
    public func healthy(port: Int) async -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(port)/health"),
            let (data, res) = try? await Self.session.data(for: URLRequest(url: url, timeoutInterval: 3)),
            (res as? HTTPURLResponse)?.statusCode == 200,
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return false }
        return obj["status"] as? String == "ok"
    }
    public func respond(
        port: Int, prompt: String, limit: Int, onText: (@Sendable (String) -> Void)? = nil
    ) async throws -> Reply {
        guard (1...65535).contains(port), let url = URL(string: "http://127.0.0.1:\(port)/v1/responses") else {
            throw Failure("Invalid API port.")
        }
        var request = URLRequest(url: url, timeoutInterval: 180)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "input": prompt, "model": "resourcebridge", "max_output_tokens": limit, "stream": true,
        ])
        let start = Date()
        let (bytes, response) = try await Self.session.bytes(for: request)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else {
            throw Failure("No generated tokens (HTTP \(code)). Check /v1/responses support and context length.")
        }
        var stream = ResponsesEventStream()
        for try await line in bytes.lines {
            if let delta = try stream.accept(line) { onText?(delta) }
        }
        if let delta = try stream.finish() { onText?(delta) }
        guard stream.completed, stream.output > 0 else {
            throw Failure("No generated tokens. Check /v1/responses support and context length.")
        }
        guard !stream.text.isEmpty else {
            throw Failure(
                "The server returned no visible text. Increase the token limit or try a different model.")
        }
        return Reply(
            text: stream.text, input: stream.input, output: stream.output,
            seconds: Date().timeIntervalSince(start))
    }
}

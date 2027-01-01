import Foundation
import Testing

@testable import BridgeCore

private func sandbox(_ run: (URL) throws -> Void) throws {
    let path = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: path) }
    try run(path)
}
private let devices = Device.parse(
    """
    Available devices:
     MTL0: Apple M4 (12124 MiB, 12123 MiB free)
     BLAS: Accelerate (0 MiB, 0 MiB free)
     RPC0: 127.0.0.1:50053 (8032 MiB, 8032 MiB free)
    """)

@Test func responsesStreamAcceptsTextAndDoneMarker() throws {
    var stream = ResponsesEventStream()
    #expect(try stream.accept(": keep-alive") == nil)
    #expect(try stream.accept("event: response.output_text.delta") == nil)
    #expect(try stream.accept("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello\"}") == nil)
    #expect(try stream.accept("") == "Hello")
    #expect(try stream.accept("event: response.completed") == nil)
    #expect(try stream.accept("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}") == nil)
    #expect(try stream.accept("") == nil)
    #expect(try stream.accept("data: [DONE]") == nil)
    #expect(try stream.accept("") == nil)
    #expect(stream.text == "Hello")
    #expect(stream.input == 1 && stream.output == 1 && stream.completed)
}

@Test func responsesStreamRejectsMalformedEventData() {
    var stream = ResponsesEventStream()
    #expect(throws: Failure.self) {
        _ = try stream.accept("data: {not-json}")
        _ = try stream.accept("")
    }
}

@Test func parseCommand() throws {
    let w = try Worker.parse("ssh -p 2222 user@worker.example")
    #expect(w.user == "user" && w.host == "worker.example" && w.port == 2222)
    let args = try w.job(.forward(52001, start: true)).arguments
    #expect(args.contains("StrictHostKeyChecking=yes"))
    #expect(args.contains("127.0.0.1:52001:127.0.0.1:50052"))
    #expect(args.last?.contains("--host 127.0.0.1") == true)
}
@Test func rejectShellAndOptions() {
    for cmd in [
        "ssh x@a;id", "ssh a@b echo hi", "ssh x@a\n", "ssh -o ProxyCommand=foo x@y", "ssh x@-o", "ssh x@a|b",
        "ssh $(id)@host", "ssh -p 65536 a@b", "ssh x@a && test", "ssh a@b >file", "ssh -p 0 u@h", "ssh -i %h a@b",
    ] {
        #expect(throws: Failure.self) { try Worker.parse(cmd) }
    }
}
@Test func rejectsOptionInUsername() {
    var w = Worker()
    w.host = "example.com"
    w.user = "-oProxyCommand"
    #expect(throws: Failure.self) { try w.job(.probe) }
}
@Test func cgroupAncestors() throws {
    let raw = "id=one\ntotal=100000\nfree=70000\nlimit=50000,10000\nlimit=70000,68000\nlimit=max,5000"
    let h = try HostInfo(raw, ms: 4)
    #expect(h.total == 50000 && h.free == 2000)
    #expect(throws: Failure.self) { try HostInfo("total=100\nfree=20", ms: 3) }
}
struct FakeRunner: CommandRunner {
    func run(_ job: Job, timeout: Double) async throws -> String { "id=machine\nos=Linux\ntotal=100\nfree=20" }
}
@Test func identityAcrossAliases() async throws {
    let client = SSHService(runner: FakeRunner())
    let first = try await client.inspect(Worker.parse("ssh user@node"))
    let second = try await client.inspect(Worker.parse("ssh other@alias"))
    #expect(first.id == second.id)
}
@Test func validDevices() {
    #expect(devices.count == 2 && devices.last?.free == 8032 * MiB)
    #expect(Device.parse("RPC0: host (1 MiB, 20 MiB free)").isEmpty)
}
@Test func argumentsAndOrder() throws {
    var plan = Plan()
    plan.split = "1,1"
    let args = try plan.arguments(path: "/tmp/model file.gguf", ports: [50053], devices: devices)
    #expect(args.first == "--rpc")
    #expect(args.contains("MTL0,RPC0") && args.contains("/tmp/model file.gguf"))
    #expect(!args.contains("0.0.0.0"))
    #expect(throws: Failure.self) { try plan.arguments(path: "/test", ports: [50054], devices: devices) }
    #expect(throws: Failure.self) { try Device.rpcArguments([50053, 50053]) }
}
@Test func invalidSplits() {
    var plan = Plan()
    for s in ["1", "1,-1", "1,0", "NaN,2", "1,,2", "1000000,1", "1,Inf"] {
        plan.split = s
        #expect(throws: Failure.self) { try plan.ratios(count: 2) }
    }
}
@Test func verifyRequiresAllocationsAndTokens() {
    var m = Metrics()
    m.accept("private message\nload_tensors: MTL0_Mapped model buffer size = 2.14 MiB\n")
    #expect(!m.verified(devices: devices, tokens: 10))
    m.accept("load_tensors: RPC0[127.0.0.1:50053] model buff")
    m.accept("er size = 10.41 MiB\n |   eval time = 34 ms, 3.14 tokens per second)\n")
    #expect(!m.verified(devices: devices, tokens: 0))
    #expect(m.verified(devices: devices, tokens: 8))
    #expect(!m.events.joined().contains("private"))
    #expect(m.speed == 3.14)
}
@Test func stagingAndKV() {
    let e = Estimate(weights: GiB, context: 1024, kvBytes: 1024, available: 8 * GiB, staging: GiB, disk: 512 * MiB)
    #expect(e.kv == MiB && e.needed > GiB)
    #expect(e.verdict == "Check staging space")
}
@Test func malformedGGUF() {
    #expect(!Header(Data("GGUF".utf8)).valid)
    #expect(!Header(Data(repeating: 255, count: 80)).valid)
}
@Test func brokenLinksAndStalePreview() throws {
    try sandbox { root in
        let t = TeleDrive(root: root)
        let fm = FileManager.default
        try fm.createDirectory(at: t.link.deletingLastPathComponent(), withIntermediateDirectories: true)
        let target = t.mounts.appending(path: "mount-1/Mac/ollama/models/blobs")
        try fm.createDirectory(at: target, withIntermediateDirectories: true)
        try fm.createSymbolicLink(atPath: t.link.path, withDestinationPath: "old")
        let status = t.inspect()
        #expect(status.broken && status.mounts.isEmpty && status.repairs.isEmpty)
        let p = LinkProposal(link: t.link, old: "old", new: target)
        #expect(throws: Failure.self) { try t.apply(p) }
        let backup = try TeleDrive.exchange(p)
        #expect(try fm.destinationOfSymbolicLink(atPath: backup.path) == "old")
        #expect(!t.inspect().broken)
        #expect(throws: Failure.self) { try TeleDrive.exchange(p) }
    }
}
@Test func refuseOrdinaryDirectory() throws {
    try sandbox { root in
        let folder = root.appending(path: "blobs")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        #expect(throws: Failure.self) { try TeleDrive.exchange(LinkProposal(link: folder, old: "old", new: root)) }
    }
}
@Test func resumeAndNoClobber() throws {
    try sandbox { root in
        let folder = root.appending(path: "destination")
        let source = root.appending(path: "example")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let bytes = Data(repeating: 9, count: 123456)
        try bytes.write(to: source)
        try bytes.prefix(8192).write(to: folder.appending(path: ".example.resourcebridge-part"))
        try Transfer.copy(source, to: folder) { _ in }
        #expect(try Data(contentsOf: folder.appending(path: "example")) == bytes)
        #expect(throws: Failure.self) { try Transfer.copy(source, to: folder) { _ in } }
    }
}
@Test func rejectMismatchedPartial() throws {
    try sandbox { root in
        let folder = root.appending(path: "destination")
        let source = root.appending(path: "example")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data([1, 2, 3]).write(to: source)
        try Data([4]).write(to: folder.appending(path: ".example.resourcebridge-part"))
        #expect(throws: Failure.self) { try Transfer.copy(source, to: folder) { _ in } }
    }
}
@Test func databaseRoundTrip() throws {
    try sandbox { url in
        let db = try Database(folder: url)
        let w = try Worker.parse("ssh user@example.org")
        try db.save(w)
        #expect(try db.load(Worker.self) == w)
    }
}
@Test func incompleteSplit() throws {
    try sandbox { folder in
        try Data(count: 36).write(to: folder.appending(path: "example-00001-of-00002.gguf"))
        let result = Catalog().scan(roots: [folder], ollama: [])
        #expect(result.first?.problem?.contains("split") == true)
    }
}
@Test func processTimeout() async throws {
    do {
        _ = try await Child().launch(Job("/bin/sleep", ["4"]), timeout: 0.1)
        Issue.record("Timed process did not fail")
    } catch { #expect(error is Failure) }
}
@Test func subprocessOutput() async throws {
    let s = try await SystemRunner().run(Job("/bin/echo", ["a;b"]), timeout: 3)
    #expect(s == "a;b\n")
}

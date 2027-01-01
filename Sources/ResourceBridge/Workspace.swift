import BridgeCore
import SwiftUI

private final class ModelProgressThrottle: @unchecked Sendable {
    private let lock = NSLock()
    private var last = 0.0

    func shouldReport(_ value: Double) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard value >= last + 0.01 || value >= 1 else { return false }
        last = value
        return true
    }
}

struct Preferences: Codable {
    var workers: [Worker] = []
    var plan = Plan()
    var bin = ""
    var groups: [String: Set<UUID>] = [:]

    var folders: [String] = []

    var interval = 3
}
@MainActor @Observable final class Workspace {
    var transfers = Transfers()
    var lastStorageScan = Date.distantPast
    var storageScanning = false
    var page = Page.overview
    var busy = 0
    var notice = ""
    var db: Database?
    var prefs = Preferences() {
        didSet { do { try db?.save(prefs) } catch { notice = error.localizedDescription } }
    }
    init() {
        do {
            let store = try Database()
            prefs = try store.load(Preferences.self) ?? Preferences()
            db = store
        } catch { notice = "Preferences unavailable. Changes are temporary. " + error.localizedDescription }
    }
    var samples = [Sample()]
    var sample: Sample { samples.last! }

    func start() async {
        refresh()
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(max(1, prefs.interval))) } catch { return }
            samples.append(Sample())
            maintain()
            if samples.count > 60 { samples.removeFirst() }
        }
    }
    func refresh() {
        if session == nil { discover() }
        scanStorage()
        index()
        for w in prefs.workers where hosts[w.id] != nil { probe(w) }
    }
    func stopAll() {
        transfers.stop()
        stopServer()
        transfer?.cancel()
        wanted.removeAll()
        for child in tunnels.values { child.stop() }
    }

    var hosts: [UUID: HostInfo] = [:]
    var failures: [UUID: String] = [:]
    var probing = Set<UUID>()
    var tunnels: [UUID: Child] = [:]
    var ports: [UUID: Int] = [:]
    var wanted: [UUID: Bool] = [:]
    var nextRetry: [UUID: Date] = [:]
    var uniqueWorkers: [Worker] {
        var seen = Set<String>()
        return prefs.workers.filter { w in
            guard w.enabled, let info = hosts[w.id] else { return false }
            return seen.insert(info.id).inserted
        }
    }
    var remoteFree: Double? {
        uniqueWorkers.isEmpty ? nil : uniqueWorkers.compactMap { hosts[$0.id]?.free }.reduce(0, +)
    }
    var nominal: Double? {
        uniqueWorkers.isEmpty ? nil : uniqueWorkers.compactMap { hosts[$0.id]?.total }.reduce(0, +)
    }
    var sshText: String {
        "\(uniqueWorkers.count) SSH \(uniqueWorkers.count==1 ? "host":"hosts")  ·  \(tunnels.count) \(tunnels.count==1 ? "tunnel":"tunnels")"
    }
    var latencyText: String {
        let ms = uniqueWorkers.compactMap { hosts[$0.id]?.ms }
        return ms.isEmpty ? "SSH latency unknown" : "SSH probe \(ms.reduce(0,+)/ms.count) ms avg"
    }
    func probe(_ w: Worker, then: Bool? = nil) {
        guard w.enabled, probing.insert(w.id).inserted else { return }
        busy += 1
        Task {
            defer {
                busy -= 1
                probing.remove(w.id)
            }
            do {
                let host = try await SSHService().inspect(w)
                guard prefs.workers.contains(w) else { return }
                hosts[w.id] = host
                if tunnels[w.id] == nil { failures[w.id] = nil }
                if let start = then { forward(w, start: start) }
            } catch {
                hosts[w.id] = nil
                failures[w.id] = error.localizedDescription
            }
        }
    }
    func forward(_ w: Worker, start: Bool) {
        guard w.enabled, tunnels[w.id] == nil, let info = hosts[w.id] else { return }
        guard !tunnels.keys.contains(where: { hosts[$0]?.id == info.id }) else {
            failures[w.id] = "Duplicate machine. A tunnel already exists."
            return
        }
        do {
            let port = try Loopback.available()
            let job = try w.job(.forward(port, start: start))
            let child = Child()
            tunnels[w.id] = child
            wanted[w.id] = start
            failures[w.id] = nil
            Task {
                try? await Task.sleep(for: .seconds(2))
                guard tunnels[w.id] === child else { return }
                ports[w.id] = port
                discover()
            }
            Task {
                try? await Task.sleep(for: .seconds(7))
                guard tunnels[w.id] === child, ports[w.id] == port,
                    !rpcDevices.contains(where: { $0.label == "127.0.0.1:\(port)" })
                else { return }
                discover()
            }
            Task {
                var reason = "SSH connection closed."
                do { _ = try await child.launch(job) } catch { reason = error.localizedDescription }
                guard tunnels[w.id] === child else { return }
                tunnels[w.id] = nil
                ports[w.id] = nil
                hosts[w.id] = nil
                failures[w.id] = reason
                nextRetry[w.id] = Date().addingTimeInterval(30)
                discover()
            }
        } catch { failures[w.id] = error.localizedDescription }
    }
    func disconnect(_ id: UUID) {
        wanted[id] = nil
        nextRetry[id] = nil
        let child = tunnels.removeValue(forKey: id)
        ports[id] = nil
        child?.stop()
        hosts[id] = nil
        failures[id] = nil
        remoteModels[id] = nil
        discover()
    }
    func maintain() {
        if Date().timeIntervalSince(lastStorageScan) > (transfers.running==nil ? 12:3){scanStorage()}
        sampleProcess()
        if session == nil, !discovering, let last = checkedAt,
            Date().timeIntervalSince(last) > 25
        {
            discover(preserve:true)
        }
        for w in prefs.workers where w.enabled {
            if let h = hosts[w.id], Date().timeIntervalSince(h.date) > 60 { probe(w) }
            if w.retry, let start = wanted[w.id], tunnels[w.id] == nil, let next = nextRetry[w.id], next < Date() {
                nextRetry[w.id] = Date().addingTimeInterval(60)
                probe(w, then: start)
            }
        }
    }

    var tools: Toolchain { Toolchain(bin: prefs.bin) }
    var devices = [Device]()
    var deviceError = ""
    var checkedAt: Date?
    var discovery = UUID()
    var discovering = false
    var external: Int?
    var excluded = Set<UUID>()
    var selectedPorts: [Int] {
        if let external { return [external] }
        return prefs.workers.filter { !excluded.contains($0.id) && $0.enabled }.compactMap { ports[$0.id] }
    }
    var rpcDevices: [Device] { devices.filter(\.remote) }
    var rpcFree: Double? { rpcDevices.isEmpty ? nil : rpcDevices.map(\.free).reduce(0, +) }
    var clusterText: String { "\(rpcDevices.count) RPC \(rpcDevices.count==1 ? "device":"devices")" }
    var version = ""
    func discover(preserve:Bool=false) {
        let token = UUID()
        discovery = token
        if !preserve{devices = []}
        deviceError = ""
        discovering = true
        let chain = tools
        let numbers = selectedPorts
        Task {
            defer { if discovery == token { discovering = false } }
            do {
                let list = try await chain.devices(ports: numbers)
                guard discovery == token else { return }
                devices = list
                checkedAt = Date()
                if let binary = chain.cli ?? chain.server,
                    let output = try? await SystemRunner().run(Job(binary, ["--version"]), timeout: 8),
                    discovery == token
                {
                    version = output.components(separatedBy: "\n").first { $0.contains("version:") } ?? ""
                }
            } catch { if discovery == token { devices=[];checkedAt=Date();deviceError = error.localizedDescription } }
        }
    }

    var volumes: [Volume] = []
    var storageText: String { "\(volumes.count) volumes • \(volumes.filter(\.remote).count) remote" }
    var transfer: Task<Void, Never>?
    var fraction = 0.0
    func scanStorage() {
        guard !storageScanning else{return}
        storageScanning=true
        lastStorageScan=Date()
        Task {
            defer { storageScanning=false }
            let provider = MountedVolumes()
            let (mounted, report) = await Task.detached(priority: .utility) {
                (provider.volumes(), TeleDrive().inspect())
            }.value
            if let old=tele,old.mounts != report.mounts {index()}
            tele = report
            volumes =
                mounted.filter { !$0.url.path.contains("/TDrive/mounts/") }
                + report.mounts.map { Volume(url: $0, tele: true) }
        }
    }
    func copyFile() {
        let file = NSOpenPanel()
        file.prompt = "Copy file"
        guard file.runModal() == .OK, let source = file.url else { return }
        let folder = NSOpenPanel()
        folder.canChooseDirectories = true
        folder.canChooseFiles = false
        folder.prompt = "Copy here"
        guard folder.runModal() == .OK, let target = folder.url else { return }
        fraction = 0
        transfer = Task.detached(priority: .utility) { [self] in
            do {
                try Transfer.copy(source, to: target) { f in Task { @MainActor in self.fraction = f } }
                await MainActor.run {
                    notice = "Copy verified and finalized."
                    transfer = nil
                    scanStorage()
                }
            } catch {
                let message =
                    error is CancellationError
                    ? "Paused. Choose the same source and folder to resume." : error.localizedDescription
                await MainActor.run {
                    notice = message
                    transfer = nil
                }
            }
        }
    }

    var tele: TeleDrive.Status?
    func repair(_ proposal: LinkProposal) {
        busy += 1
        Task {
            defer {
                busy -= 1
                scanStorage()
                index()
            }
            do {
                let backup = try await Task.detached { try TeleDrive().apply(proposal) }.value
                notice = "Link verified. Previous link retained at " + backup.path
            } catch { notice = error.localizedDescription }
        }
    }

    var catalog = [Model]()
    var remoteModels: [UUID: [Model]] = [:]
    var models: [Model] { catalog + prefs.workers.filter { $0.enabled }.flatMap { remoteModels[$0.id] ?? [] } }
    var selected: Model?
    var scanning = false
    var memoryBudget:Double? {activeMemory}
    var before:Double?;var after:Double?;var resident:Double?;var peak:Double?
    var sessionMemory=DeviceMemory(devices:[],external:nil,managed:[:],age:0)
    var began:Date?;var stopped:Date?;var sessionError:String?
    func index() {
        guard !scanning else { return }
        scanning = true
        busy += 1
        let downloadedStores = transfers.jobs.filter{$0.source == .ollama && $0.status == .completed}.compactMap{try? OllamaStore.root(for:$0.target)}
        let extra = prefs.folders.map { URL(fileURLWithPath: $0) }
        Task {
            let items = await Task.detached(priority: .utility) {
                let cloud = TeleDrive().inspect().mounts
                let roots = ["models", "llama.cpp/models", "colibri-models", ".cache/llama.cpp"].map {
                    home.appending(path: $0)
                }
                let stores = [".ollama/models", ".ollama-tdrive/models"].map { home.appending(path: $0) }
                return Catalog().scan(
                    roots: roots + extra + cloud,
                    ollama: Array(Set(stores+downloadedStores)) + cloud.map { $0.appending(path: "ollama/models") })
            }.value
            catalog = items
            if let current = selected { selected = items.first { $0.id == current.id } }
            scanning = false
            busy -= 1
        }
    }
    func indexSSH(_ worker: Worker) {
        busy += 1
        Task {
            defer { busy -= 1 }
            do {
                let list = try await Catalog().remote(worker)
                remoteModels[worker.id] = list
                notice = "\(list.count) GGUF files found on " + worker.name
            } catch { notice = error.localizedDescription }
        }
    }
    func addFolder() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        p.prompt = "Index folder"
        if p.runModal() == .OK, let path = p.url?.path, !prefs.folders.contains(path) {
            prefs.folders.append(path)
            index()
        }
    }

    func selectModelAndStart(_ id: String) {
        guard let model = models.first(where: { $0.id == id }), model.problem == nil, !model.remote else { return }
        selected = model
        startServer()
    }

    var session: Child?
    var preparingModel = false
    var stagingProgress = 0.0
    var preparationTask: Task<Void, Never>?
    var activePlan = Plan()
    var activeDevices = [Device]()
    var activeName = ""
    var healthy = false
    var serverStarted: Date?
    var metrics = Metrics()
    var chat = [String]()
    var reply: Reply?
    var sending = false
    var chatTask: Task<Void, Never>?
    var streamingReplyID: UUID?
    var api: any InferenceBackend = LocalServer()
    var sessionText: String {
        session == nil ? "No active session" : healthy ? "1 active session" : "Starting or unavailable"
    }
    var verified: Bool { metrics.verified(devices: activeDevices, tokens: reply?.output ?? 0) }
    var endpointPort: Int { session == nil ? prefs.plan.port : activePlan.port }
    var baseURL: String { "http://127.0.0.1:\(endpointPort)/v1" }
    func startServer() {
        do {
            guard session == nil, !preparingModel, let model = selected, model.problem == nil, !model.remote,
                FileManager.default.isReadableFile(atPath: model.path)
            else { throw Failure("Choose a readable model in Models.") }
            if !selectedPorts.isEmpty && !deviceError.isEmpty { throw Failure(deviceError) }
            if model.staging && model.bytes + 256 * MiB > (sample.diskFree ?? 0) {
                throw Failure("Insufficient local staging space for network weights.")
            }
            guard tools.serverJob != nil else {
                throw Failure("llama-server not found. Select a compatible build in Settings.")
            }
            _ = try Loopback.available(prefs.plan.port)
            if model.staging {
                preparingModel = true
                stagingProgress = 0
                activeName = model.name
                notice = "Copying model to the local cache…"
                let modelID = model.id
                let path = model.path
                let bytes = model.bytes
                let progress = ModelProgressThrottle()
                preparationTask = Task.detached(priority: .userInitiated) { [weak self] in
                    do {
                        let cachedPath = try ModelCache.prepare(path: path, expectedBytes: bytes) { fraction in
                            guard progress.shouldReport(fraction) else { return }
                            Task { @MainActor [weak self] in
                                guard self?.preparingModel == true else { return }
                                self?.stagingProgress = fraction
                            }
                        }
                        try Task.checkCancellation()
                        await MainActor.run {
                            guard let self, self.preparingModel else { return }
                            self.preparationTask = nil
                            self.preparingModel = false
                            self.stagingProgress = 1
                            do { try self.launchServer(modelID: modelID, modelPath: cachedPath) }
                            catch { self.notice = error.localizedDescription }
                        }
                    } catch {
                        await MainActor.run {
                            guard let self, self.preparingModel else { return }
                            self.preparationTask = nil
                            self.preparingModel = false
                            self.stagingProgress = 0
                            if !(error is CancellationError) { self.notice = error.localizedDescription }
                        }
                    }
                }
                return
            }
            try launchServer(modelID: model.id, modelPath: model.path)
        } catch { notice = error.localizedDescription }
    }
    private func launchServer(modelID: String, modelPath: String) throws {
        guard session == nil, let model = selected, model.id == modelID else {
            throw Failure("The selected model changed during preparation. Select it again and start the server.")
        }
        guard var job = tools.serverJob else {
            throw Failure("llama-server not found. Select a compatible build in Settings.")
        }
        _ = try Loopback.available(prefs.plan.port)
        job.arguments += try prefs.plan.arguments(path: modelPath, ports: selectedPorts, devices: devices)
        let child = Child()
        if !selectedPorts.isEmpty && reading.slices.filter(\.remote).count != rpcDevices.count {
            throw Failure("A worker is stale or duplicated. Refresh RAM Cluster first.")
        }
        sessionMemory = reading
        before = reading.total
        after = nil
        peak = nil
        resident = nil
        began = Date()
        stopped = nil
        sessionError = nil
        session = child
        serverStarted = Date()
        metrics = Metrics()
        chat = []
        reply = nil
        healthy = false
        notice = ""
        activePlan = prefs.plan
        activeDevices = devices
        activeName = model.name
        Task {
            do {
                _ = try await child.launch(
                    job,
                    stream: { [weak self = self] part in
                        Task { @MainActor in if self?.session === child { self?.metrics.accept(part) } }
                    })
            } catch { if session === child { notice = error.localizedDescription; sessionError = notice } }
            if session === child { stopServer() }
        }
        Task {
            while session === child {
                let ready = await api.healthy(port: activePlan.port)
                guard session === child else { return }
                healthy = ready
                if ready && after == nil { after = remainingNow }
                try? await Task.sleep(for: .seconds(ready ? 5 : 2))
            }
        }
    }
    func stopServer() {
        preparationTask?.cancel()
        preparationTask = nil
        preparingModel = false
        stagingProgress = 0
        if session != nil {stopped=Date();sampleProcess()}
        session?.stop()
        session = nil
        serverStarted = nil
        healthy = false
        chatTask?.cancel()
        chatTask = nil
        streamingReplyID = nil
        sending = false
    }
    func send(_ prompt: String, benchmark: Bool = false) {
        guard !sending, let child = session, healthy else { return }
        sending = true
        chat.append("You  ·  " + prompt)
        let streamID = UUID()
        streamingReplyID = streamID
        chat.append("Model  ·  ")
        chatTask = Task {
            do {
                let onText: @Sendable (String) -> Void = { [weak self] delta in
                    Task { @MainActor [weak self] in
                        guard let self, self.streamingReplyID == streamID, let last = self.chat.indices.last,
                            self.chat[last].hasPrefix("Model  ·  ")
                        else { return }
                        self.chat[last] += delta
                    }
                }
                let r = try await api.respond(
                    port: activePlan.port, prompt: prompt, limit: benchmark ? 16 : 128, onText: onText)
                guard session === child else { return }
                sessionError=nil
                reply = r
                streamingReplyID = nil
                if let last = chat.indices.last { chat[last] = "Model  ·  " + r.text }
            } catch {
                if session === child {
                    streamingReplyID = nil
                    notice = error.localizedDescription
                    sessionError = notice
                }
            }
            if session === child { sending = false }
        }
    }
}

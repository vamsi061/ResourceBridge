import BridgeCore
import SwiftUI

struct Integrations: View {
    @Bindable var state: Workspace
    @ViewState var client = "Codex CLI"
    let clients = ["Codex CLI", "OpenCode", "VS Code", "API client", "Ollama", "OmniRoute"]
    var config: String {
        switch client {
        case "Codex CLI":
            return """
                model = "resourcebridge"
                model_provider = "resourcebridge"

                [model_providers.resourcebridge]
                name = "ResourceBridge"
                base_url = "\(state.baseURL)"
                wire_api = "responses"
                requires_openai_auth = false
                """
        case "OpenCode":
            return """
                {
                  "provider": {
                    "resourcebridge": {
                      "npm": "@ai-sdk/openai-compatible",
                      "name": "ResourceBridge",
                      "options": { "baseURL": "\(state.baseURL)" },
                      "models": { "resourcebridge": { "name": "ResourceBridge" } }
                    }
                  },
                  "model": "resourcebridge/resourcebridge"
                }
                """
        case "Ollama": return "OLLAMA_HOST=http://127.0.0.1:11434 ollama list"
        case "API client":
            return
                "curl \(state.baseURL)/responses -H 'Content-Type: application/json' -d '{\"model\":\"resourcebridge\",\"input\":\"Hello\",\"max_output_tokens\":32}'"
        default: return "Base URL: \(state.baseURL)\nModel: resourcebridge\nProvider: OpenAI compatible"
        }
    }
    var help: String {
        switch client {
        case "Codex CLI":
            "Review the TOML below. Merge provider settings into ~/.codex/config.toml and put the model keys above any tables. Keep your existing settings. Codex needs the Responses API and a model with enough context for tools."
        case "OpenCode": "Merge the provider and model into opencode.json. Use a model that supports tool calls."
        case "Ollama":
            "Ollama runs separately from llama.cpp. List local models with this command. Ollama does not use this app’s RPC cluster."
        case "API client": "Test the Responses endpoint from Terminal after starting a server."
        default:
            "In your client’s OpenAI-compatible provider settings, enter these values. Field names and authentication requirements vary by extension."
        }
    }
    var body: some View {
        Panel("Client configuration", "puzzlepiece.extension") {
            Picker("Client", selection: $client) { ForEach(clients, id: \.self) { Text($0) } }.pickerStyle(
                .segmented
            ).labelsHidden()
            HStack {
                Text(client).font(.title3.bold())
                Spacer()
                if client != "Ollama" {
                    Badge(state.healthy ? "Server healthy" : "Server offline", state.healthy ? .aqua : .secondary)
                }
            }
            Hint(help)
            Text(config).font(.system(.body, design: .monospaced)).textSelection(.enabled).padding(16).frame(
                maxWidth: .infinity, alignment: .leading
            ).background(Color.muted, in: RoundedRectangle(cornerRadius: 10))
            HStack {
                Button("Copy", systemImage: "doc.on.doc") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(config, forType: .string)
                    state.notice = "Copied. No configuration files changed."
                }.buttonStyle(.borderedProminent)
                Spacer()
                if client != "Ollama" { Button("Manage server") { state.page = .inference } }
            }
        }
        Panel("Local tools", "wrench.and.screwdriver") {
            ForEach(["codex", "ollama", "opencode", "omniroute"], id: \.self) { tool in
                Detail(tool, paths(tool).first ?? "Not found in common paths")
            }
        }
    }
    func paths(_ tool: String) -> [String] {
        [home.path + "/.local/bin", home.path + "/.opencode/bin", "/opt/homebrew/bin", "/usr/local/bin"].map {
            $0 + "/" + tool
        }.filter { FileManager.default.isExecutableFile(atPath: $0) }
    }
}
struct Issue {
    let title: String, why: String, evidence: String, fix: String, page: Page
    init(_ title: String, _ why: String, _ evidence: String, _ fix: String, _ page: Page) {
        self.title = title
        self.why = why
        self.evidence = evidence
        self.fix = fix
        self.page = page
    }
}
extension Workspace {
    var issues: [Issue] {
        var list = [Issue]()
        if tele?.broken == true {
            list.append(
                Issue(
                    "Ollama blobs link is broken", "TDrive may have remounted under a new name.",
                    tele?.old ?? "Unreachable", "Mount TDrive and review the replacement link.", .storage))
        }
        if volumes.contains(where: { $0.fs == "webdav" }) {
            list.append(
                Issue(
                    "WebDAV storage limitations", "Locking, seeking or atomic replacement may fail.",
                    "WebDAV mounted. Remote quota may be unknown.",
                    "Keep staging space available and copy weights to local storage if reads fail.", .storage))
        }
        if let free = sample.diskFree, free < 8 * GiB {
            list.append(
                Issue(
                    "Local storage is low", "Large model copies can exhaust staging space.",
                    size(free) + " free • warning below 8 GiB", "Choose a smaller model or another local volume.",
                    .storage))
        }
        if let free = sample.available, free < GiB {
            list.append(
                Issue(
                    "Low available RAM", "Active workloads may be competing for memory.",
                    size(free) + " estimated available", "Reduce context length or stop unused workloads.",
                    .cluster))
        }
        for w in prefs.workers {
            if let failure = failures[w.id] {
                list.append(
                    Issue(
                        "SSH • " + w.name, "The last probe or connection ended unexpectedly.", failure,
                        "Verify network access, host key and worker status, then retry.", .ssh))
            }
            if hosts[w.id] != nil && !uniqueWorkers.contains(w) {
                list.append(
                    Issue(
                        "Duplicate machine", "Two profiles returned the same identity.",
                        w.name + " excluded from RAM totals", "Use only one tunnel per physical host.", .ssh))
            }
        }
        if let started = serverStarted, !healthy, Date().timeIntervalSince(started) > 90 {
            list.append(
                Issue(
                    "Server not ready",
                    "Slow transfers, unavailable workers or incompatible weights may delay loading.",
                    metrics.events.last ?? "No healthy response within 90 seconds.",
                    "Inspect loading events and check SSH connections.", .inference))
        }
        if tools.serverJob == nil {
            list.append(
                Issue(
                    "No server executable", "The llama.cpp build may be incomplete.",
                    "llama-server or compatible adapter missing", "Choose a trusted binary directory.", .settings))
        }
        if !deviceError.isEmpty {
            list.append(
                Issue(
                    "Device discovery failed", "Check the tunnel, RPC protocol and build flags.", deviceError,
                    "Use matching binaries built with GGML_RPC enabled.", .cluster))
        }
        if sample.metalName == nil {
            list.append(
                Issue(
                    "Metal unavailable", "No default GPU was returned.", "MTLCreateSystemDefaultDevice failed",
                    "Check access to Metal and the local runtime.", .settings))
        }
        if session == nil, (try? Loopback.available(prefs.plan.port)) == nil {
            list.append(
                Issue(
                    "API port unavailable", "Another service may be listening.", "127.0.0.1:\(prefs.plan.port)",
                    "Change the API port before starting.", .inference))
        }
        for m in models {
            if let problem = m.problem {
                list.append(
                    Issue(
                        "Incomplete model • " + m.name, "The file is unavailable, truncated or unsupported.",
                        problem, "Verify the original model or finish its download.", .models))
            }
        }
        if let selected {
            let est = selected.estimate(
                context: prefs.plan.context, available: memoryBudget, disk: sample.diskFree)
            if est.verdict != "May fit" {
                list.append(
                    Issue(
                        "Model compatibility", "The plan may exceed available resources.",
                        est.verdict + " • " + size(est.needed) + " estimated",
                        "Adjust the cluster, context length or storage.", .models))
            }
        }
        if !FileManager.default.fileExists(atPath: "/usr/bin/clang")
            || !["/usr/local/bin/cmake", "/opt/homebrew/bin/cmake"].contains(
                where: FileManager.default.isExecutableFile(atPath:))
        {
            list.append(
                Issue(
                    "Build tools not found in common paths", "Source builds need a compiler and CMake.",
                    "One or both tools not detected. Existing binaries can still run.",
                    "Check the toolchain before rebuilding llama.cpp.", .settings))
        }
        return list
    }
}
struct Diagnostics: View {
    @Bindable var state: Workspace
    var body: some View {
        let issues = state.issues
        if issues.isEmpty {
            ContentUnavailableView(
                "No current findings", systemImage: "checkmark.circle",
                description: Text("Checks cover detected devices, indexed models and recent sessions."))
        }
        ForEach(issues.indices, id: \.self) { i in
            let issue = issues[i]
            Panel {
                HStack {
                    Label(issue.title, systemImage: "exclamationmark.triangle").font(.headline)
                    Spacer()
                    Button("Open " + issue.page.rawValue) { state.page = issue.page }
                }
                Hint(issue.why)
                Text(issue.evidence).font(.callout.monospaced()).textSelection(.enabled)
                Label(issue.fix, systemImage: "arrow.turn.down.right").foregroundStyle(.secondary)
            }
        }
    }
}
struct PreferencesView: View {
    @Bindable var state: Workspace
    var body: some View {
        Panel("Monitoring", "waveform.path.ecg") {
            Picker("Sample interval", selection: $state.prefs.interval) {
                ForEach([1, 3, 5, 10], id: \.self) { Text("\($0) seconds") }
            }.fixedSize()
            Hint(
                "RAM availability estimates free plus inactive pages. Metal’s recommended working set shares installed RAM. The chart keeps the latest 60 readings in memory."
            )
        }
        Panel("llama.cpp", "terminal") {
            Detail("CLI", state.tools.cli ?? "Unavailable")
            Detail(
                "Server",
                state.tools.server ?? (state.tools.helper == nil ? nil : state.tools.library) ?? "Unavailable")
            Detail("Local RPC binary", state.tools.rpc ?? "Unavailable")
            Hint(
                "Only choose a trusted build. Refresh executes device discovery. A compatible shared server library can be launched by the bundled helper."
            )
            HStack {
                Button("Select binary folder…") {
                    let p = NSOpenPanel()
                    p.canChooseFiles = false
                    p.canChooseDirectories = true
                    if p.runModal() == .OK, let url = p.url {
                        state.prefs.bin = url.path
                        state.discover()
                    }
                }
                Button("Use default paths") {
                    state.prefs.bin = ""
                    state.discover()
                }
            }
        }
        Panel("Model folders", "folder") {
            Hint(
                "Scans ~/models, ~/colibri-models, ~/llama.cpp/models, the llama.cpp cache, Ollama manifests and mounted TDrive storage."
            )
            ForEach(state.prefs.folders, id: \.self) { path in
                HStack {
                    Text(path).textSelection(.enabled)
                    Spacer()
                    Button("Stop indexing") {
                        state.prefs.folders.removeAll { $0 == path }
                        state.index()
                    }
                }
            }
            Button("Add folder…") { state.addFolder() }.disabled(state.scanning)
        }
        Hint(
            "ResourceBridge 0.2.0 • Profiles and preferences stay on this Mac. SSH credentials remain with OpenSSH."
        )
    }
}

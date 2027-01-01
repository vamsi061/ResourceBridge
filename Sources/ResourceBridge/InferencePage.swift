import BridgeCore
import SwiftUI

struct InferencePage: View {
    @Bindable var state: Workspace
    @ViewState var prompt = ""
    var running: Bool { state.session != nil || state.preparingModel }
    var body: some View {
        MemoryPanel(state:state)
        Panel {
            HStack {
                Label("llama.cpp server", systemImage: "waveform").font(.headline)
                Badge(
                    state.preparingModel ? "Preparing local model" : running ? state.healthy ? "Healthy" : "Waiting for health check" : "Stopped",
                    running ? state.healthy ? .aqua : .orange : .secondary)
                Spacer()
                if running {
                    Button("Stop", systemImage: "stop.fill", role: .destructive) { state.stopServer() }
                } else {
                    Button("Start server", systemImage: "play.fill") { state.startServer() }.buttonStyle(
                        .borderedProminent
                    ).disabled(
                        state.selected == nil || state.selected?.problem != nil || state.selected?.remote == true
                            || state.discovering)
                }
            }
            if running {
                Detail("Model", state.activeName)
                if state.preparingModel {
                    ProgressView(value: state.stagingProgress).progressViewStyle(.linear)
                    Hint("Copying network model to the local cache · \(Int(state.stagingProgress * 100))%")
                } else if !state.healthy {
                    ProgressView().progressViewStyle(.linear)
                    Hint(state.metrics.events.last ?? "Starting llama.cpp and loading model weights…")
                }
            } else {
                HStack {
                    Picker("Model", selection: Binding(
                        get: { state.selected?.id ?? "" },
                        set: { state.selectModelAndStart($0) }
                    )) {
                        Text(state.models.isEmpty ? "No models found" : "Choose a GGUF or Ollama model").tag("")
                        ForEach(state.models) { model in
                            Text("\(model.name) · \(model.location)").tag(model.id)
                                .disabled(model.problem != nil || model.remote)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .help("Picking a model starts the server.")
                    Button("Browse models") { state.page = .models }
                    if let selected = state.selected, let cli = state.tools.cli {
                        Button("Copy CLI command") {
                            do {
                                let args = try state.prefs.plan.arguments(
                                    path: selected.path, ports: state.selectedPorts, devices: state.devices,
                                    server: false)
                                let line = Job(cli, args).quotedForTerminal
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(line, forType: .string)
                                state.notice =
                                    "Copied the llama-cli command. Review it in Terminal before running."
                            } catch { state.notice = error.localizedDescription }
                        }.disabled(state.discovering)
                    }
                    Spacer()
                    Text("Port")
                    TextField("Port", value: $state.prefs.plan.port, format: .number.grouping(.never)).frame(
                        width: 85)
                }
                PlanEditor(plan: $state.prefs.plan, count: state.devices.count)
            }
            Detail(
                "Devices",
                (running ? state.activeDevices : state.devices).map(\.id).joined(separator: ", ").nonempty
                    ?? "Local default")
            HStack {
                Text(state.baseURL).font(.callout.monospaced()).textSelection(.enabled)
                Spacer()
                Button("Connect Codex") { state.page = .integrations }
            }
            Hint(
                "Local API without authentication. Use trusted models and a trusted Mac. Only connect RPC endpoints you control."
            )
        }
        if !running,let model=state.selected { PlanningPanel(state:state,model:model) }
        if state.began != nil { BenchmarkPanel(state:state) }
        if running || !state.metrics.events.isEmpty {
            Panel(running ? "Session metrics" : "Last session", "chart.bar") {
                if state.activeDevices.contains(where: \.remote) {
                    Badge(
                        state.verified ? "Distributed run verified" : "Awaiting allocations and a generated reply",
                        state.verified ? .aqua : .orange)
                }
                ForEach(state.metrics.allocations.keys.sorted(), id: \.self) { key in
                    Detail(key, size(state.metrics.allocations[key], precision: 2))
                }
                if let r = state.reply {
                    Detail(
                        "Context used",
                        "\((r.input+r.output)) / \(state.metrics.context ?? state.activePlan.context) tokens")
                    Detail(
                        "Last response",
                        "\(r.output) tokens in \(r.seconds.formatted(.number.precision(.fractionLength(2)))) s")
                    Detail(
                        "Generation rate",
                        state.metrics.speed.map { "\($0.formatted()) tokens/s" } ?? "Unavailable")
                }
                DisclosureGroup("Filtered server events • \(state.metrics.events.count)") {
                    Text(state.metrics.events.joined(separator: "\n")).textSelection(.enabled).font(
                        .caption.monospaced()
                    ).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        Panel("Test prompt", "bubble.left.and.bubble.right") {
            ForEach(Array(state.chat.suffix(8).enumerated()), id: \.offset) { _, line in
                Text(line).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(10)
                    .background(Color.muted, in: RoundedRectangle(cornerRadius: 9))
            }
            HStack {
                TextField("Send a standalone prompt", text: $prompt).textFieldStyle(.roundedBorder).onSubmit {
                    submit()
                }
                if state.sending { ProgressView().controlSize(.small) }
                Button("Send") { submit() }.disabled(prompt.isEmpty)
                Button("Benchmark") { state.send("Once upon a time", benchmark: true) }
            }.disabled(!state.healthy || state.sending)
            Hint(
                "Benchmark requests up to 16 tokens. A verified run requires recognized devices, model buffers on each, and a generated response."
            )
        }
    }
    func submit() {
        if !prompt.isEmpty && state.healthy && !state.sending {
            state.send(prompt)
            prompt = ""
        }
    }
}
extension String { var nonempty: String? { isEmpty ? nil : self } }

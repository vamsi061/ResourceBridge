import BridgeCore
import SwiftUI

struct Library: View {
    @Bindable var state: Workspace
    @ViewState var search = ""
    var filtered: [Model] {
        state.models.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }
    }
    var body: some View {
        HStack {
            TextField("Filter models", text: $search).textFieldStyle(.roundedBorder)
            Spacer()
            Button("Download Model",systemImage:"arrow.down.circle"){state.transfers.showForm=true}.buttonStyle(.borderedProminent)
            Menu("Scan SSH") { ForEach(state.uniqueWorkers) { w in Button(w.name) { state.indexSSH(w) } } }
                .disabled(state.uniqueWorkers.isEmpty).fixedSize()
            Button("Add folder…", systemImage: "folder.badge.plus") { state.addFolder() }.disabled(state.scanning)
        }
        HStack {
            Badge(size(state.memoryBudget) + " estimated headroom", .bridge)
            Spacer()
            Text("Context")
            TextField("Tokens", value: $state.prefs.plan.context, format: .number.grouping(.never)).frame(
                width: 90)
            Button("Change cluster") { state.page = .cluster }
        }
        if filtered.isEmpty {
            Panel {
                ContentUnavailableView(
                    state.scanning ? "Looking for models…" : "No matching models", systemImage: "cube",
                    description: Text("Choose a folder with GGUF weights or scan a connected host."))
            }
        }
        LazyVStack(spacing: 12) {
            ForEach(filtered) { model in
                ModelCard(state: state, model: model)
            }
        }
    }
}
struct ModelCard: View {
    @Bindable var state: Workspace
    let model: Model
    var estimate: Estimate {
        model.estimate(
            context: state.prefs.plan.context, available: state.memoryBudget, disk: state.sample.diskFree)
    }
    var body: some View {
        Panel {
            HStack {
                Image(systemName: "cube").font(.title2).foregroundStyle(.indigo)
                Text(model.name).font(.headline).lineLimit(1).help(model.name)
                Badge(model.location)
                Spacer()
                if let problem = model.problem {
                    Badge(problem, .orange)
                } else {
                    Badge(estimate.verdict, estimate.verdict == "May fit" ? .aqua : .orange)
                }
            }
            HStack {
                Text(size(model.bytes) + " weights")
                Divider()
                Text(model.quant == "Unknown" ? "Quantization unknown" : model.quant)
                Divider()
                Text(model.header.architecture ?? "Architecture unknown")
                Spacer()
                Text(size(estimate.needed) + " estimated").fontWeight(.medium)
            }.foregroundStyle(.secondary)
            DisclosureGroup("Compatibility and location") {
                VStack(alignment: .leading, spacing: 8) {
                    Hint(model.path)
                    Detail(
                        "KV cache",
                        size(estimate.kv)
                            + (model.header.kvBytes == nil ? " at 256 KiB per token (assumed)" : " at FP16"))
                    Detail("Runtime reserve", size(estimate.overhead))
                    Detail("Local staging", size(estimate.staging))
                    if let context = model.header.context { Detail("Training context", String(context)) }
                    Hint(
                        "Estimates use the selected devices. Layers, driver overhead and manual splits can still prevent loading."
                    )
                }.padding(.top, 8)
            }
            HStack {
                if model.remote {
                    Hint("Mount the remote folder and add it to the library to run locally.")
                } else {
                    Button("Reveal") {
                        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: model.path)])
                    }
                    Spacer()
                    Button("Use for inference", systemImage: "play.fill") {
                        state.selected = model
                        state.page = .inference
                    }.disabled(model.problem != nil)
                }
            }
        }
    }
}

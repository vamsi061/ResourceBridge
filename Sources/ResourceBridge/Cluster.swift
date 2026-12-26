import BridgeCore
import SwiftUI

struct Cluster: View {
    @Bindable var state: Workspace
    @ViewState var port = 50053
    @ViewState var group = ""
    var body: some View {
        HStack(spacing: 12) {
            Stat(
                "Nominal capacity", size(state.sample.installed + (state.nominal ?? 0)),
                "Mac + unique probed hosts", "square.stack.3d.up")
            Stat("Host RAM free", size(state.remoteFree), "After reported cgroup limits", "memorychip", .violet)
            Stat("RPC free", size(state.rpcFree), "Device report • may overlap RAM", "bolt.horizontal", .aqua)
        }
        Panel {
            HStack {
                Label("Inference devices", systemImage: "cpu").font(.headline)
                Spacer()
                if state.discovering {
                    ProgressView().controlSize(.small)
                    Hint("Querying llama.cpp…")
                }
                Button("Check devices") { state.discover() }.disabled(state.discovering)
            }
            if !state.deviceError.isEmpty { Text(state.deviceError).foregroundStyle(.orange) }
            ForEach(state.devices) { d in
                HStack(spacing: 12) {
                    Badge(d.id, d.remote ? .aqua : .bridge).frame(width: 80, alignment: .leading)
                    Text(d.label).lineLimit(1).frame(width: 170, alignment: .leading)
                    ProgressView(value: d.free / d.total).tint(d.remote ? Color.aqua : .bridge)
                    Text(size(d.free) + " free / " + size(d.total)).font(.callout.monospacedDigit()).frame(
                        width: 175, alignment: .trailing)
                }
            }
            if state.rpcDevices.isEmpty {
                Hint(
                    "To use remote memory, connect a worker over SSH or verify an existing trusted loopback tunnel."
                )
            }
            HStack {
                if !state.version.isEmpty { Hint(state.version) }
                Spacer()
                if let time = state.checkedAt, !state.devices.isEmpty {
                    Hint("Checked " + time.formatted(date: .omitted, time: .standard))
                }
            }
        }
        Panel("Cluster members", "point.3.connected.trianglepath.dotted") {
            HStack {
                Button("Manage SSH workers", systemImage: "plus") { state.page = .ssh }
                Spacer()
                if state.external != nil {
                    Badge("Existing loopback • \(String(port))", .aqua)
                    Button("Detach") {
                        state.external = nil
                        state.discover()
                    }
                } else {
                    Text("Existing tunnel").foregroundStyle(.secondary)
                    TextField("Port", value: $port, format: .number.grouping(.never)).frame(width: 85)
                    Button("Attach & verify") {
                        state.external = port
                        state.discover()
                    }.disabled(!(1...65535).contains(port))
                }
            }
            if state.external != nil {
                Hint("Only the attached port is selected. Detaching leaves the external process running.")
            } else if !state.prefs.workers.isEmpty {
                ForEach(state.prefs.workers) { w in
                    HStack {
                        Toggle(
                            w.name,
                            isOn: Binding(
                                get: { !state.excluded.contains(w.id) },
                                set: { on in
                                    if on { state.excluded.remove(w.id) } else { state.excluded.insert(w.id) }
                                    state.discover()
                                }))
                        Spacer()
                        if let h = state.hosts[w.id] { Text(size(h.free) + " available") }
                        if let n = state.ports[w.id] {
                            Badge("Port " + String(n), .bridge)
                        } else {
                            Button("Connect") { state.probe(w, then: false) }.disabled(
                                !w.enabled || state.probing.contains(w.id))
                        }
                    }
                }
                HStack {
                    TextField("Cluster name", text: $group)
                    Button("Save selection") {
                        state.prefs.groups[group] = Set(state.prefs.workers.map(\.id)).subtracting(state.excluded)
                        group = ""
                    }.disabled(group.isEmpty)
                    Menu("Load cluster") {
                        ForEach(state.prefs.groups.keys.sorted(), id: \.self) { name in
                            Button(name) {
                                state.excluded = Set(state.prefs.workers.map(\.id)).subtracting(
                                    state.prefs.groups[name] ?? [])
                                state.discover()
                            }
                        }
                    }.disabled(state.prefs.groups.isEmpty).fixedSize()
                }
                Hint("Selected workers join inference after connecting. Check the device list before starting.")
            }
        }
        if state.session != nil {
            Panel("Running model • " + state.activeName, "waveform") {
                if state.metrics.allocations.isEmpty { Hint("Waiting for llama.cpp allocation events…") }
                ForEach(state.metrics.allocations.keys.sorted(), id: \.self) { key in
                    Detail(key, size(state.metrics.allocations[key], precision: 2))
                }
                Button("View session") { state.page = .inference }
            }
        }
        Panel {
            HStack {
                Label("Layer distribution", systemImage: "slider.horizontal.3").font(.headline)
                Spacer()
                Button("Open inference") { state.page = .inference }
            }
            PlanEditor(plan: $state.prefs.plan, count: state.devices.count)
        }
    }
}
struct PlanEditor: View {
    @Binding var plan: Plan
    let count: Int
    var body: some View {
        HStack {
            Text("Layers")
            TextField("Layers", value: $plan.layers, format: .number.grouping(.never)).frame(width: 65)
            Text("Context")
            TextField("Tokens", value: $plan.context, format: .number.grouping(.never)).frame(width: 85)
            Text("Tensor split")
            TextField("Automatic", text: $plan.split)
        }
        Hint(
            "One positive weight per device in order (\(count) selected). Leave blank for automatic distribution.")
    }
}

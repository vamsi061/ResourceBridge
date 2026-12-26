import BridgeCore
import SwiftUI

struct Connections: View {
    @Bindable var state: Workspace
    @ViewState var editing: Worker?
    @ViewState var removing: Worker?
    var body: some View {
        HStack {
            Hint("OpenSSH uses your local agent or a key file. Host verification is required.")
            Spacer()
            Button("Add worker", systemImage: "plus") { editing = Worker() }.buttonStyle(.borderedProminent)
        }.sheet(item: $editing) { w in WorkerEditor(state: state, worker: w) }
            .alert(
                "Remove worker?",
                isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                presenting: removing
            ) { w in
                Button("Remove", role: .destructive) {
                    state.disconnect(w.id)
                    state.prefs.workers.removeAll { $0.id == w.id }
                }
                Button("Cancel", role: .cancel) {}
            } message: { w in
                Text("Close this app’s SSH session and forget \(w.name)?")
            }
        if state.prefs.workers.isEmpty {
            Panel {
                ContentUnavailableView(
                    "Connect a worker", systemImage: "terminal",
                    description: Text(
                        "Add a trusted Linux or Windows host. Paste an SSH command to fill the connection details."
                    ))
                Hint(
                    "For a new host, verify its fingerprint with your administrator and connect in Terminal first. Passwords are never collected."
                )
            }
        }
        ForEach(state.prefs.workers) { w in
            Panel {
                HStack {
                    Label(w.name, systemImage: "server.rack").font(.headline)
                    Badge(
                        w.enabled
                            ? state.probing.contains(w.id)
                                ? "Checking" : state.hosts[w.id] == nil ? "Offline" : "Probed" : "Disabled",
                        state.hosts[w.id] != nil ? .aqua : .secondary)
                    Spacer()
                    Toggle(
                        "Enabled",
                        isOn: Binding(
                            get: { w.enabled },
                            set: { value in
                                if let index = state.prefs.workers.firstIndex(of: w) {
                                    state.prefs.workers[index].enabled = value
                                    if !value { state.disconnect(w.id) }
                                }
                            })
                    ).toggleStyle(.switch).controlSize(.small)
                    Menu {
                        Button("Edit") { editing = w }
                        Button("Forget…", role: .destructive) { removing = w }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }.menuStyle(.borderlessButton).frame(width: 38)
                }
                Hint("\(w.user)@\(w.host)  ·  Port \(w.port)  ·  \(w.key.isEmpty ? "SSH agent" : "Identity file")")
                if let h = state.hosts[w.id] {
                    HStack(alignment: .top, spacing: 24) {
                        VStack {
                            Detail("Platform", h.os)
                            Detail("Logical CPUs", h.cpu)
                            Detail("GPU", h.gpu.isEmpty ? "Unreported" : h.gpu)
                        }
                        Divider()
                        VStack {
                            Detail("RAM free", size(h.free) + " / " + size(h.total))
                            Detail("Disk free", size(h.space) + " / " + size(h.disk))
                            Detail(
                                "Uptime",
                                h.uptime.map {
                                    ($0 / 3600).formatted(.number.precision(.fractionLength(1))) + " h"
                                } ?? "Unknown")
                        }
                    }
                    Hint(
                        "Probe completed in \(h.ms) ms at \(h.date.formatted(date:.omitted,time:.standard)). Includes authentication and commands."
                    )
                    if !state.uniqueWorkers.contains(w) { Badge("Duplicate host • excluded from totals", .orange) }
                }
                if let reason = state.failures[w.id] {
                    Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
                HStack {
                    Button("Probe") { state.probe(w) }
                    if state.tunnels[w.id] != nil {
                        Button("Disconnect") { state.disconnect(w.id) }
                        if let port = state.ports[w.id] {
                            Badge(
                                state.rpcDevices.contains { $0.label == "127.0.0.1:\(port)" }
                                    ? "RPC verified • " + String(port) : "Tunnel • " + String(port), .bridge)
                        }
                    } else {
                        Button("Tunnel to RPC") { state.probe(w, then: false) }
                        if !w.windows { Button("Start RPC + tunnel") { state.probe(w, then: true) } }
                    }
                    Spacer()
                    Text("RPC 127.0.0.1:\(String(w.rpcPort))").font(.caption.monospaced()).foregroundStyle(
                        .secondary)
                }.disabled(!w.enabled || state.probing.contains(w.id))
            }
        }
    }
}

struct WorkerEditor: View {
    @Environment(\.dismiss) var dismiss
    @Bindable var state: Workspace
    @ViewState var worker: Worker
    @ViewState var command = ""
    @ViewState var error = ""
    @ViewState var useKey = false
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("SSH worker").font(.title2.bold())
            HStack {
                TextField("ssh -p 2222 user@host", text: $command)
                Button("Parse") {
                    do {
                        let x = try Worker.parse(command)
                        worker.name = x.name
                        worker.host = x.host
                        worker.user = x.user
                        worker.port = x.port
                        worker.key = x.key
                        useKey = !x.key.isEmpty
                        error = ""
                    } catch { self.error = error.localizedDescription }
                }
            }
            Form {
                TextField("Name", text: $worker.name)
                TextField("Host", text: $worker.host)
                TextField("Username", text: $worker.user)
                TextField("SSH port", value: $worker.port, format: .number.grouping(.never))
                TextField("RPC port", value: $worker.rpcPort, format: .number.grouping(.never))
                Picker("Platform", selection: $worker.windows) {
                    Text("Linux").tag(false)
                    Text("Windows").tag(true)
                }
                Picker("Authentication", selection: $useKey) {
                    Text("SSH agent / default identities").tag(false)
                    Text("Key file").tag(true)
                }
                if useKey {
                    HStack {
                        TextField("Identity", text: $worker.key)
                        Button("Choose…") {
                            let p = NSOpenPanel()
                            if p.runModal() == .OK { worker.key = p.url?.path ?? "" }
                        }
                    }
                }
                Toggle("Retry interrupted sessions while open", isOn: $worker.retry)
            }
            Hint("Only the path to your key is saved. Unlock keys with your SSH agent. Saving does not connect.")
            if !error.isEmpty { Text(error).foregroundStyle(.orange) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save worker") {
                    do {
                        if !useKey { worker.key = "" }
                        if useKey && worker.key.isEmpty { throw Failure("Choose a key file.") }
                        try worker.validate()
                        if worker.name.isEmpty { worker.name = worker.host }
                        if let i = state.prefs.workers.firstIndex(where: { $0.id == worker.id }) {
                            state.disconnect(worker.id)
                            state.prefs.workers[i] = worker
                        } else {
                            state.prefs.workers.append(worker)
                        }
                        dismiss()
                    } catch { self.error = error.localizedDescription }
                }.keyboardShortcut(.defaultAction)
            }
        }.padding(24).frame(width: 510).onAppear { useKey = !worker.key.isEmpty }
    }
}

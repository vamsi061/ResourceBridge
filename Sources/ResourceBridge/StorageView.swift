import BridgeCore
import SwiftUI

struct StoragePage: View {
    @Bindable var state: Workspace
    @ViewState var preview: LinkProposal?
    var body: some View {
        HStack {
            Hint("Local staging available • " + size(state.sample.diskFree))
            Spacer()
            if let transfer = state.transfer {
                ProgressView(value: state.fraction).frame(width: 130)
                Button("Pause") { transfer.cancel() }
            } else {
                Button("Copy or resume…", systemImage: "arrow.left.arrow.right") { state.copyFile() }
            }
            Button("Browse…", systemImage: "folder") { browse(nil) }
        }
        if let t = state.tele {
            Panel("TDrive", "cloud") {
                HStack {
                    Badge(t.mounts.isEmpty ? "No active mount" : "Mounted", t.mounts.isEmpty ? .secondary : .aqua)
                    if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.jeetraj.tdrive") {
                        Button("Open TDrive") { NSWorkspace.shared.open(app) }
                    }
                    Badge(
                        t.broken ? "Broken Ollama link" : t.old == nil ? "No symbolic link" : "Link resolves",
                        t.broken ? .orange : .secondary)
                }
                Detail("TDrive local staging in use", size(t.stagingBytes))
                if let old = t.old { Hint("Ollama blobs → " + (old as NSString).abbreviatingWithTildeInPath) }
                if t.broken && t.repairs.isEmpty {
                    Hint(
                        "Mount TDrive and check Mac/ollama/models/blobs, then refresh. The existing link will stay in place."
                    )
                }
                ForEach(t.repairs) { proposal in
                    Button("Review repair to " + proposal.new.path) { preview = proposal }
                }
            }.alert(
                "Replace broken blobs link?",
                isPresented: Binding(get: { preview != nil }, set: { if !$0 { preview = nil } }),
                presenting: preview
            ) { p in
                Button("Repair link") { state.repair(p) }
                Button("Cancel", role: .cancel) {}
            } message: { p in
                Text(
                    "Link: \\(p.link.path)\\nCurrent: \\(p.old)\\nProposed: \\(p.new.path)\\nThe old symlink will be saved alongside the repaired link. No model data moves."
                )
            }
        }
        ForEach(state.volumes) { volume in
            Panel {
                HStack {
                    Image(systemName: volume.remote ? "network" : "externaldrive").foregroundStyle(Color.bridge)
                        .font(.title2)
                    Text(volume.name).font(.headline)
                    Badge(volume.fs)
                    Badge(volume.writable ? "Read / write" : "Read only", volume.writable ? .aqua : .orange)
                    Spacer()
                    Button("Browse") { browse(volume.url) }
                }
                Hint((volume.url.path as NSString).abbreviatingWithTildeInPath)
                if let total = volume.total, let used = volume.used, total > 0 {
                    ProgressView(value: min(1, used / total)).tint(Color.bridge)
                }
                HStack {
                    Text(size(volume.used) + " used")
                    Spacer()
                    Text(size(volume.free) + " free")
                    Spacer()
                    Text(size(volume.total) + " total")
                }.font(.callout.monospacedDigit())
                if volume.tele || volume.fs == "webdav" {
                    Hint(
                        "Remote quota and cache use are unknown. File locks, seeking and atomic renames may be unavailable. Keep enough local space for staging."
                    )
                }
            }
        }
        ForEach(state.uniqueWorkers) { w in
            if let h = state.hosts[w.id] {
                Panel(w.name + " • SSH home", "server.rack") {
                    Detail("Filesystem", h.fs + " · " + (h.writable ? "Writable" : "Write access unknown"))
                    Detail("Available", size(h.space) + " / " + size(h.disk))
                }
            }
        }
        Hint(
            "Copies use an exclusive partial file and never replace an existing destination. Resume checks the saved prefix. The system file browser can navigate mounted providers."
        )
    }
    func browse(_ url: URL?) {
        let p = NSOpenPanel()
        p.directoryURL = url
        p.canChooseDirectories = true
        p.canChooseFiles = true
        p.prompt = "Reveal in Finder"
        if p.runModal() == .OK, let u = p.url { NSWorkspace.shared.activateFileViewerSelecting([u]) }
    }
}

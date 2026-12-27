import BridgeCore
import SwiftUI

@main struct ResourceBridgeApp: App {
    @ViewState private var state = Workspace()
    var body: some Scene {
        Window("ResourceBridge", id: "main") {
            Shell(state: state).frame(minWidth: 1020, minHeight: 710)
                .tint(.bridge)
                .onDisappear { state.stopAll() }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) {
                    _ in state.stopAll()
                }
        }.defaultSize(width: 1200, height: 830)
    }
}

struct Shell: View {
    @Bindable var state: Workspace
    var body: some View {
        NavigationSplitView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 10) {
                    Mark()
                    Text("ResourceBridge").font(.system(size: 16, weight: .bold))
                }.padding(.leading, 18).padding(.top, 12)
                List(selection: $state.page) {
                    group("Workspace", [.overview, .cluster, .ssh, .storage])
                    group("AI tools", [.models, .downloads, .inference, .integrations])
                    group("System", [.diagnostics, .settings])
                }.listStyle(.sidebar)
                Divider()
                HStack {
                    Image(systemName: "laptopcomputer").font(.title2)
                    VStack(alignment: .leading) {
                        Text("This Mac").fontWeight(.medium)
                        Text(size(Double(ProcessInfo.processInfo.physicalMemory)) + " installed").font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }.padding(.horizontal, 18).padding(.bottom, 19)
            }.navigationSplitViewColumnWidth(min: 205, ideal: 217, max: 260)
        } detail: {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack {
                        Text(state.page.rawValue).font(.system(size: 27, weight: .bold))
                        Spacer()
                        if state.busy > 0 { ProgressView().controlSize(.small) }
                        Button {
                            state.refresh()
                        } label: {
                            Label("Refresh", systemImage: "arrow.clockwise")
                        }.keyboardShortcut("r")
                    }.padding(.bottom, 4)
                    if !state.notice.isEmpty {
                        HStack {
                            Image(systemName: "info.circle").foregroundStyle(Color.bridge)
                            Text(state.notice).textSelection(.enabled)
                            Spacer()
                            Button {
                                state.notice = ""
                            } label: {
                                Image(systemName: "xmark")
                            }.buttonStyle(.plain)
                        }
                        .padding(12).background(Color.bridge.opacity(0.09), in: RoundedRectangle(cornerRadius: 10))
                    }
                    destination.id(state.page)
                }.padding(.horizontal, 26).padding(.top, 10).padding(.bottom, 20)
            }.id(state.page).background(Color(nsColor: .windowBackgroundColor)).navigationTitle("")
        }.task { await state.start() }
        .sheet(isPresented:$state.transfers.showForm){DownloadForm(state:state)}
    }
    func group(_ title: String, _ pages: [Page]) -> some View {
        Section(title) {
            ForEach(pages) { item in Label(item.rawValue, systemImage: item.icon).padding(.vertical, 5).tag(item) }
        }
    }
    @ViewBuilder var destination: some View {
        switch state.page {
        case .overview: Overview(state: state)
        case .ssh: Connections(state: state)
        case .cluster: Cluster(state: state)
        case .storage: StoragePage(state: state)
        case .downloads: Downloads(state:state)
        case .models: Library(state: state)
        case .inference: InferencePage(state: state)
        case .integrations: Integrations(state: state)
        case .diagnostics: Diagnostics(state: state)
        case .settings: PreferencesView(state: state)
        }
    }
}

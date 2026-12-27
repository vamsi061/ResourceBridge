import BridgeCore
import Charts
import SwiftUI

struct Overview: View {
    @Bindable var state: Workspace
    var mac: Sample { state.sample }
    var body: some View {
        MemoryPanel(state:state)
        HStack(spacing: 12) {
            Stat("Available RAM", size(mac.available), "of \(size(mac.installed)) installed", "memorychip")
            Stat("Remote RAM", size(state.remoteFree), "Available via SSH", "server.rack", .violet)
            Stat(
                "RPC memory", size(state.rpcFree), "Free on recognized devices",
                "point.3.connected.trianglepath.dotted", .aqua)
            Stat("Local disk", size(mac.diskFree), "Free of \(size(mac.diskTotal))", "internaldrive", .orange)
        }
        HStack(alignment: .top, spacing: 14) {
            Panel {
                HStack {
                    Text("Memory activity").font(.headline)
                    Spacer()
                    Badge("Live", .aqua)
                }
                HStack(spacing: 15) {
                    legend("In use", size(mac.used), .bridge)
                    legend("Available", size(mac.available), .aqua)
                    Spacer()
                }
                Chart(state.samples) { p in
                    if let used = p.used, let free = p.available {
                        AreaMark(
                            x: .value("Time", p.id), yStart: .value("Base", 0), yEnd: .value("Used", used / GiB)
                        ).foregroundStyle(
                            LinearGradient(
                                colors: [Color.bridge.opacity(0.23), .bridge.opacity(0.01)], startPoint: .top,
                                endPoint: .bottom))
                        LineMark(
                            x: .value("Time", p.id), y: .value("In use", used / GiB),
                            series: .value("Metric", "Used")
                        ).foregroundStyle(Color.bridge).lineStyle(StrokeStyle(lineWidth: 2.4)).interpolationMethod(
                            .monotone)
                        LineMark(
                            x: .value("Time", p.id), y: .value("Available", free / GiB),
                            series: .value("Metric", "Free")
                        ).foregroundStyle(Color.aqua).lineStyle(StrokeStyle(lineWidth: 2)).interpolationMethod(
                            .monotone)
                    }
                }.chartYScale(domain: 0...(mac.installed / GiB))
                    .chartXScale(
                        domain: (state.samples.first?.id ?? mac.id)...max(
                            mac.id, (state.samples.first?.id ?? mac.id).addingTimeInterval(10))
                    )
                    .chartXAxis {
                        AxisMarks(values: .automatic(desiredCount: 4)) { v in
                            AxisValueLabel(centered: false, anchor: .top) {
                                if let date = v.as(Date.self) {
                                    Text(date, format: .dateTime.minute().second()).font(.caption2).fixedSize()
                                }
                            }
                        }
                    }
                    .chartYAxis {
                        AxisMarks(position: .leading, values: .automatic(desiredCount: 5)) { v in
                            AxisGridLine(stroke: StrokeStyle(dash: [3, 4]))
                            AxisValueLabel { if let n = v.as(Double.self) { Text("\(n.formatted()) GiB") } }
                        }
                    }
                    .frame(height: 128).overlay {
                        if state.samples.count < 2 { Hint("Collecting memory samples…") }
                    }
            }
            Panel("This Mac", "laptopcomputer") {
                Detail("Processor", mac.metalName ?? "Unknown")
                Detail("Metal budget", size(mac.workingSet))
                Divider()
                Detail("Device capacity", size(mac.installed + (state.nominal ?? 0)))
                Hint("Installed RAM plus distinct SSH hosts. Metal shares Mac memory. RPC capacity may overlap.")
                Spacer(minLength: 0)
            }.frame(width: 285, height: 229)
        }
        Panel {
            HStack {
                Text("Resource map").font(.headline)
                Spacer()
                Text("Select a node to inspect").font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 0) {
                node("This Mac", mac.metalName ?? "Local", "laptopcomputer", .bridge, .settings)
                wire
                node("Coordinator", state.sessionText, "waveform", .violet, .inference)
                wire
                VStack(spacing: 10) {
                    node("RAM Cluster", state.clusterText, "server.rack", .aqua, .cluster)
                    node("Storage", state.storageText, "externaldrive", .orange, .storage)
                }
            }
            Divider()
            HStack {
                Badge(state.sshText)
                Spacer()
                Text(state.latencyText)
                Spacer()
                Text(state.sessionText)
            }.foregroundStyle(.secondary).font(.callout)
        }
    }
    var wire: some View { Rectangle().fill(.secondary.opacity(0.28)).frame(width: 32, height: 1) }
    func node(_ title: String, _ info: String, _ icon: String, _ color: Color, _ page: Page) -> some View {
        Button {
            state.page = page
        } label: {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 18)).frame(width: 37, height: 37).foregroundStyle(color)
                    .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).fontWeight(.semibold)
                    Text(info).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }.padding(9).background(Color.muted, in: RoundedRectangle(cornerRadius: 12)).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
    func legend(_ title: String, _ value: String, _ color: Color) -> some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(title).foregroundStyle(.secondary)
            Text(value).fontWeight(.medium).monospacedDigit()
        }.font(.callout)
    }
}

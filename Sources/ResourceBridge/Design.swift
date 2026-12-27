import BridgeCore
import SwiftUI

enum Page: String, CaseIterable, Identifiable {
    case overview = "Overview"
    case cluster = "RAM Cluster"
    case ssh = "SSH Connections"
    case storage = "Storage"
    case downloads = "Downloads"
    case models = "Models"
    case inference = "Inference"
    case integrations = "Integrations"
    case diagnostics = "Diagnostics"
    case settings = "Settings"
    var id: String { rawValue }
    var icon: String {
        switch self {
        case .overview: "square.grid.2x2"
        case .cluster: "memorychip"
        case .ssh: "terminal"
        case .storage: "externaldrive"
        case .downloads: "arrow.down.circle"
        case .models: "cube"
        case .inference: "waveform"
        case .integrations: "puzzlepiece.extension"
        case .diagnostics: "stethoscope"
        case .settings: "gearshape"
        }
    }
}
extension Color {
    static let bridge = Color(red: 0.19, green: 0.44, blue: 0.95)
    static let aqua = Color(red: 0.02, green: 0.66, blue: 0.61)
    static let violet = Color(red: 0.58, green: 0.39, blue: 0.94)
    static let muted = Color.secondary.opacity(0.09)
}
struct Mark: View {
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10).fill(
                LinearGradient(colors: [.bridge, .indigo], startPoint: .topLeading, endPoint: .bottomTrailing))
            Image(systemName: "point.3.connected.trianglepath.dotted").font(.system(size: 21, weight: .semibold))
                .foregroundStyle(.white)
        }.frame(width: 34, height: 34)
    }
}
struct Panel<Content: View>: View {
    let title: String
    var symbol: String
    @ViewBuilder let content: () -> Content
    init(_ title: String = "", _ symbol: String = "", @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.symbol = symbol
        self.content = content
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !title.isEmpty { Label(title, systemImage: symbol).font(.system(size: 14, weight: .semibold)) }
            content()
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(.primary.opacity(0.085)))
            .shadow(color: .black.opacity(0.025), radius: 4, y: 2)
    }
}
struct Badge: View {
    let text: String
    var color: Color = .secondary
    init(_ text: String, _ color: Color = .secondary) {
        self.text = text
        self.color = color
    }
    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(text).font(.system(size: 11, weight: .medium))
        }
        .padding(.horizontal, 9).padding(.vertical, 5).background(color.opacity(0.10), in: Capsule())
    }
}
struct Hint: View {
    var text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }
}
struct Stat: View {
    let title: String
    let value: String
    let note: String
    let icon: String
    var color: Color
    init(_ title: String, _ value: String, _ note: String, _ icon: String, _ color: Color = .bridge) {
        self.title = title
        self.value = value
        self.note = note
        self.icon = icon
        self.color = color
    }
    var body: some View {
        Panel {
            HStack {
                Image(systemName: icon).foregroundStyle(color)
                Text(title).foregroundStyle(.secondary).fontWeight(.medium)
            }
            Text(value).font(.system(size: 25, weight: .semibold, design: .rounded)).monospacedDigit()
                .contentTransition(.numericText())
            Text(note).font(.caption).foregroundStyle(.secondary).help(note)
        }.lineLimit(1).minimumScaleFactor(0.75)
    }
}
struct Detail: View {
    let label: String
    let value: String
    init(_ label: String, _ value: String) {
        self.label = label
        self.value = value
    }
    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).foregroundStyle(.secondary)
            Spacer()
            Text(value).multilineTextAlignment(.trailing).textSelection(.enabled).monospacedDigit()
        }
    }
}
typealias ViewState<Value> = SwiftUI.State<Value>

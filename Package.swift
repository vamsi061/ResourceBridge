// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "ResourceBridge", platforms: [.macOS(.v14)],
    products: [.executable(name: "ResourceBridge", targets: ["ResourceBridge"])],
    targets: [
        .target(name: "BridgeCore"),
        .executableTarget(name: "ResourceBridge", dependencies: ["BridgeCore"]),
        .testTarget(name: "BridgeCoreTests", dependencies: ["BridgeCore"]),
    ]
)

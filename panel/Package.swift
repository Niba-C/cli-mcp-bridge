// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OCBridgePanel",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "OCBridgePanel", targets: ["OCBridgePanel"])],
    targets: [.executableTarget(name: "OCBridgePanel")]
)

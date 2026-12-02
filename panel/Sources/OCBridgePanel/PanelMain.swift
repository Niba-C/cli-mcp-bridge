import AppKit
import Foundation
import SwiftUI

private struct LaunchOptions {
    var nodePath: String?
    var cliPath: String?
    var configPath: String?
    var dataPath: String?
    var smoke = false

    init(arguments: [String]) throws {
        if let url = Bundle.main.url(forResource: "Launch", withExtension: "json"),
           let data = try? Data(contentsOf: url),
           let paths = try? JSONDecoder().decode(LaunchPaths.self, from: data) {
            let resources = url.deletingLastPathComponent()
            nodePath = Self.resolve(paths.nodePath, in: resources)
            cliPath = Self.resolve(paths.cliPath, in: resources)
        }
        var arguments = arguments.makeIterator()
        while let argument = arguments.next() {
            if argument == "--smoke" {
                smoke = true
                continue
            }
            guard let path = arguments.next(), path.hasPrefix("/") else {
                throw LaunchError.invalidArguments
            }
            switch argument {
            case "--node": nodePath = path
            case "--cli": cliPath = path
            case "--config": configPath = path
            case "--data-dir": dataPath = path
            default: throw LaunchError.invalidArguments
            }
        }
    }

    private static func resolve(_ path: String, in resources: URL) -> String {
        path.hasPrefix("/") ? path : resources.appendingPathComponent(path).standardizedFileURL.path
    }

    enum LaunchError: LocalizedError {
        case invalidArguments
        var errorDescription: String? { "应用缺少桥接入口，请重新安装管理面板。" }
    }

    private struct LaunchPaths: Decodable {
        let nodePath: String
        let cliPath: String
    }
}

@MainActor
private final class PanelAppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

@MainActor
private struct PanelApplication: App {
    static var client: BridgeClient?
    @NSApplicationDelegateAdaptor(PanelAppDelegate.self) private var delegate

    var body: some Scene {
        WindowGroup("MCP 桥接管理") {
            if let client = Self.client {
                PanelView(client: client)
                    .frame(minWidth: 760, minHeight: 520)
            }
        }
        .defaultSize(width: 970, height: 680)
    }
}

@main
@MainActor
struct PanelMain {
    static func main() async {
        do {
            let options = try LaunchOptions(arguments: Array(CommandLine.arguments.dropFirst()))
            guard let nodePath = options.nodePath, let cliPath = options.cliPath else {
                throw LaunchOptions.LaunchError.invalidArguments
            }
            let client = BridgeClient(nodePath: nodePath, cliPath: cliPath,
                                      configPath: options.configPath, dataPath: options.dataPath)
            if options.smoke {
                let status = try await client.status()
                print("MCP daemon \(status.state). Backends: \(status.backends.map(\.id).joined(separator: ", ")).")
                return
            }
            PanelApplication.client = client
            PanelApplication.main()
        } catch {
            FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
}

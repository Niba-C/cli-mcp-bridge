import Foundation

enum BridgeAction: String, CaseIterable, Sendable {
    case start
    case stop
    case restart
}

struct BridgeStatus: Decodable, Sendable {
    let state: String
    let configFile: String?
    let dataDir: String?
    let loadedConfigPath: String?
    let defaultBackend: String?
    let loadedDefaultBackend: String?
    let restartRequired: Bool?
    let backends: [BridgeBackend]
    let warnings: [String]
    let configError: String?
    let serviceEpoch: Int?
    let pendingApprovals: Int?
    let activeRunId: String?
    let activeRunIds: [String]?
    let controlChannelIsolation: String?
    let pid: Int?
}

struct BridgeBackend: Decodable, Identifiable, Sendable {
    let id: String
    let configured: Bool
    let enabled: Bool
    let loaded: Bool?
    let runtimeState: String
    let defaultModel: String?
    let allowedModels: [String]
    let configuredVersion: String?
    let observedVersion: String?
    let recentProbeVersion: String?
    let recentProbeFailed: Bool?
    let recentProbeCheckedAt: String?
    let differences: [String]

    var runningVersion: String? {
        guard runtimeState == "running", let observedVersion,
              !observedVersion.isEmpty, observedVersion != "unobserved" else { return nil }
        return observedVersion
    }

    var probeVersionLabel: String {
        if let recentProbeVersion { return "最近探测 \(recentProbeVersion)" }
        return recentProbeFailed == true ? "探测失败" : "未探测"
    }
}

struct BridgeVersionCheck: Decodable, Sendable {
    let observedVersion: String?
    let sdkStatus: SDKStatus?

    struct SDKStatus: Decodable, Sendable {
        let message: String?
    }

    var version: String? {
        guard let observedVersion, !observedVersion.isEmpty, observedVersion != "unobserved" else { return nil }
        return observedVersion
    }

    var message: String {
        let summary = version.map { "本地探测版本 \($0)" } ?? "本地探测失败，未能读取版本号。"
        return [summary, sdkStatus?.message].compactMap { $0 }.joined(separator: "\n")
    }
}

struct BridgeClient: Sendable {
    let nodePath: String
    let cliPath: String
    let configPath: String?
    let dataPath: String?

    init(nodePath: String, cliPath: String, configPath: String? = nil, dataPath: String? = nil) {
        self.nodePath = nodePath
        self.cliPath = cliPath
        self.configPath = configPath
        self.dataPath = dataPath
    }

    func status() async throws -> BridgeStatus {
        let result = try await run(["status", "--json"], useConfig: true)
        if let snapshot = try? JSONDecoder().decode(BridgeStatus.self, from: result.stdout),
           result.exitCode == 0 || (result.exitCode == 4 && snapshot.state == "unavailable") {
            return snapshot
        }
        if result.exitCode != 0 {
            throw BridgeClientError(message: result.failureMessage)
        }
        throw BridgeClientError(message: "无法读取桥接服务的状态数据。")
    }

    func perform(_ action: BridgeAction) async throws -> String {
        try await command([action.rawValue], useConfig: action != .stop)
    }

    func probe(backendID: String) async throws -> BridgeVersionCheck {
        guard ["opencode", "codebuddy", "qoder"].contains(backendID) else {
            throw BridgeClientError(message: "无法识别后端 \(backendID)。")
        }
        let result = try await run(["backends", "probe", backendID, "--json"], useConfig: true)
        guard result.exitCode == 0 else { throw BridgeClientError(message: result.failureMessage) }
        return try JSONDecoder().decode(BridgeVersionCheck.self, from: result.stdout)
    }

    /// Forms opt into the defaults accepted by their specific CLI command.
    func command(_ arguments: [String], cwd: String? = nil,
                 useConfig: Bool = false, useData: Bool = true) async throws -> String {
        let result = try await run(arguments, cwd: cwd, useConfig: useConfig, useData: useData)
        return try result.message()
    }

    private func run(_ command: [String], cwd: String? = nil,
                     useConfig: Bool, useData: Bool = true) async throws -> BridgeCommandResult {
        let separator = command.firstIndex(of: "--") ?? command.endIndex
        let supplied = command[..<separator]
        var defaults: [String] = []
        if useConfig, let configPath,
           !supplied.contains(where: { $0 == "--config" || $0.hasPrefix("--config=") }) {
            defaults += ["--config", configPath]
        }
        if useData, let dataPath,
           !supplied.contains(where: { $0 == "--data-dir" || $0.hasPrefix("--data-dir=") }) {
            defaults += ["--data-dir", dataPath]
        }
        let commandArguments = [cliPath] + supplied + defaults + command[separator...]

        return try await Task.detached(priority: .userInitiated) {
            let manager = FileManager.default
            let directory = manager.temporaryDirectory
                .appendingPathComponent("ocbridge-panel-\(UUID().uuidString)", isDirectory: true)
            try manager.createDirectory(at: directory, withIntermediateDirectories: false,
                                        attributes: [.posixPermissions: 0o700])
            defer { try? manager.removeItem(at: directory) }

            // Separate files let both output streams drain even when the CLI writes a long error.
            let stdout = directory.appendingPathComponent("stdout")
            let stderr = directory.appendingPathComponent("stderr")
            try Data().write(to: stdout)
            try Data().write(to: stderr)
            let stdoutHandle = try FileHandle(forWritingTo: stdout)
            defer { try? stdoutHandle.close() }
            let stderrHandle = try FileHandle(forWritingTo: stderr)
            defer { try? stderrHandle.close() }

            let process = Process()
            process.executableURL = URL(fileURLWithPath: nodePath)
            process.arguments = commandArguments
            var environment = ProcessInfo.processInfo.environment
            let nodeDirectory = URL(fileURLWithPath: nodePath).deletingLastPathComponent().path
            environment["PATH"] = nodeDirectory + ":" + (environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
            process.environment = environment
            if let cwd { process.currentDirectoryURL = URL(fileURLWithPath: cwd, isDirectory: true) }
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = stdoutHandle
            process.standardError = stderrHandle
            do {
                try process.run()
            } catch {
                throw BridgeClientError(message: "无法执行 ocbridge。\(error.localizedDescription)")
            }
            process.waitUntilExit()

            return BridgeCommandResult(exitCode: process.terminationStatus,
                                       stdout: try Data(contentsOf: stdout),
                                       stderr: try Data(contentsOf: stderr))
        }.value
    }
}

private struct BridgeCommandResult: Sendable {
    let exitCode: Int32
    let stdout: Data
    let stderr: Data

    var failureMessage: String {
        if let detail = try? JSONDecoder().decode(BridgeErrorEnvelope.self, from: stdout) {
            if let message = detail.error?.message, !message.isEmpty { return message }
            if detail.state == "busy" { return "后台还有活动任务或待批审批，请等待结束。" }
        }
        let output = text(stdout)
        if !output.isEmpty { return output }
        let diagnostic = text(stderr)
        if !diagnostic.isEmpty { return diagnostic }
        return "ocbridge 执行失败，退出码 \(exitCode)。"
    }

    func message() throws -> String {
        guard exitCode == 0 else { throw BridgeClientError(message: failureMessage) }
        let output = text(stdout)
        return output.isEmpty ? "操作已完成。" : output
    }

    private func text(_ data: Data) -> String {
        String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

private struct BridgeErrorEnvelope: Decodable {
    struct Detail: Decodable {
        let message: String
    }

    let error: Detail?
    let state: String?
}

private struct BridgeClientError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

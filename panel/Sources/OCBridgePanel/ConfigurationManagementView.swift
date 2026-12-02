import AppKit
import SwiftUI

struct ConfigurationManagementView: View {
    let client: BridgeClient
    let status: BridgeStatus?
    var onTargetChanged: (String, String) -> Void = { _, _ in }
    var onChanged: () -> Void = {}
    @StateObject private var request = ManagementRequest()
    @State private var nextConfig = ""
    @State private var nextData = ""
    @State private var outputPath = ""
    @State private var templateBackend = "opencode"
    @State private var executable = ""
    @State private var firstModel = ""
    @State private var auth = "cli-login"
    @State private var credential = ""
    @State private var migrationExecutable = ""
    @State private var migrationProvider = ""
    @State private var overwrite = false
    @State private var confirmOverwrite = false
    @State private var confirmMigration = false
    @State private var details = ""
    @State private var showingOffline = false
    @State private var scenarios = [String]()
    @State private var scenario = ""
    @State private var testApproval = "allow"
    @State private var stopAfter = ""
    @State private var stopIntent = "cancel"
    @State private var testOutput = ""
    @State private var confirmTestOverwrite = false

    private var configPath: String { client.configPath ?? status?.configFile ?? "" }
    private var dataPath: String { client.dataPath ?? status?.dataDir ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            ManagementPageHeader(title: "配置") {
                Button("本机诊断", systemImage: "stethoscope", action: diagnostics)
                    .buttonStyle(.borderedProminent)
                ManagementMoreMenu(label: "更多配置操作") {
                    Button("版本信息") { inspect(["version"]) }
                    Button("MCP 工具列表") { inspect(["tools", "list"]) }
                    Divider()
                    Button("后台进程状态") { inspect(["daemon", "status"] + targetDataFlag(status, client)) }
                        .disabled(dataPath.isEmpty)
                    Button("审批通道状态") {
                        inspect(["operator", "status", "--json"] + targetDataFlag(status, client))
                    }
                    .disabled(dataPath.isEmpty || status?.state != "running")
                    Divider()
                    Button("复制 MCP 启动参数") { copyLaunchArguments() }
                        .disabled(dataPath.isEmpty)
                    Button("复制前台调试命令") { copyForegroundCommand() }
                        .disabled(configPath.isEmpty || dataPath.isEmpty)
                }
            }
            .disabled(request.active)
            Divider()
            ScrollViewReader { reader in
                ScrollView { configurationCards }
                    .onChange(of: details) {
                        if !details.isEmpty { reader.scrollTo("configuration-result", anchor: .top) }
                    }
            }
        }
        .onChange(of: configPath, initial: true) { _, value in nextConfig = value }
        .onChange(of: dataPath, initial: true) { _, value in nextData = value }
        .task(id: showingOffline) {
            if showingOffline && scenarios.isEmpty { loadScenarios() }
        }
        .alert("覆盖选定的配置文件？", isPresented: $confirmOverwrite) {
            Button("取消", role: .cancel) {}
            Button("覆盖并创建", role: .destructive, action: initialize)
        } message: { Text(outputPath) }
        .alert("迁移当前配置？", isPresented: $confirmMigration) {
            Button("取消", role: .cancel) {}
            Button("备份并迁移", action: migrate)
        } message: { Text(configPath) }
        .alert("覆盖已有的测试结果文件？", isPresented: $confirmTestOverwrite) {
            Button("取消", role: .cancel) {}
            Button("覆盖并运行", role: .destructive, action: runScenario)
        } message: { Text(testOutput.managementTrimmed) }
    }

    private var configurationCards: some View {
        VStack(alignment: .leading, spacing: 14) {
            ManagementRequestFeedback(request: request)
            if !details.isEmpty {
                ManagementSection(title: "结果") { ManagementText(text: details) }
                    .id("configuration-result")
            }
            ManagementSection(title: "当前配置") {
                ManagementPathField(title: "配置文件", path: $nextConfig)
                ManagementPathField(title: "数据目录", path: $nextData, selection: .directory)
                HStack {
                    Button("切换管理目标") { onTargetChanged(nextConfig.managementTrimmed, nextData.managementTrimmed) }
                        .disabled(!nextConfig.hasPrefix("/") || !nextData.hasPrefix("/") ||
                                  (nextConfig == configPath && nextData == dataPath))
                    Button("在 Finder 显示配置") {
                        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: configPath)])
                    }
                    .disabled(configPath.isEmpty)
                }
            }
            ManagementSection(title: "验证与迁移") {
                Button("验证当前配置") { checkConfig() }.disabled(configPath.isEmpty)
                DisclosureGroup("迁移旧配置") {
                    VStack(alignment: .leading, spacing: 8) {
                        ManagementPathField(title: "OpenCode 可执行文件（可选）", path: $migrationExecutable)
                        ManagementPathField(title: "供应商配置文件（可选）", path: $migrationProvider)
                        Button("生成备份并迁移") { confirmMigration = true }.disabled(configPath.isEmpty)
                    }
                    .padding(.top, 8)
                }
            }
            ManagementSection(title: "创建配置") {
                Picker("默认后端", selection: $templateBackend) {
                    Text("OpenCode").tag("opencode")
                    Text("CodeBuddy").tag("codebuddy")
                    Text("Qoder").tag("qoder")
                }
                .pickerStyle(.segmented)
                ManagementPathField(title: "新配置文件", path: $outputPath, selection: .save)
                if templateBackend != "opencode" {
                    ManagementPathField(title: "可执行文件", path: $executable)
                    TextField("默认模型 ID", text: $firstModel).textFieldStyle(.roundedBorder)
                    if templateBackend == "qoder" {
                        Picker("认证方式", selection: $auth) {
                            Text("复用登录").tag("cli-login")
                            Text("凭据文件").tag("credential-file")
                        }
                        if auth == "credential-file" {
                            ManagementPathField(title: "凭据文件", path: $credential)
                        }
                    }
                }
                Toggle("允许覆盖选定文件", isOn: $overwrite)
                Button("创建配置") {
                    if overwrite { confirmOverwrite = true } else { initialize() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!outputPath.hasPrefix("/") || (templateBackend != "opencode" && (!executable.hasPrefix("/") ||
                    firstModel.managementTrimmed.isEmpty || (templateBackend == "qoder" && auth == "credential-file" && !credential.hasPrefix("/")))))
            }
            offlineTest
        }
        .padding(22)
        .frame(maxWidth: 1050)
        .frame(maxWidth: .infinity, alignment: .top)
        .disabled(request.active)
    }

    private var offlineTest: some View {
        ManagementSection(title: "开发诊断") {
            DisclosureGroup("离线模拟", isExpanded: $showingOffline) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Picker("场景", selection: $scenario) {
                            if scenarios.isEmpty { Text("未加载").tag("") }
                            ForEach(scenarios, id: \.self) { name in Text(name).tag(name) }
                        }
                        Button("刷新场景", action: loadScenarios)
                    }
                    Picker("模拟审批", selection: $testApproval) {
                        Text("允许").tag("allow")
                        Text("拒绝").tag("deny")
                        Text("超时").tag("timeout")
                    }
                    HStack {
                        TextField("停止前毫秒数（可选）", text: $stopAfter).textFieldStyle(.roundedBorder)
                        Picker("停止方式", selection: $stopIntent) {
                            Text("中断").tag("interrupt")
                            Text("取消").tag("cancel")
                            Text("关闭").tag("close")
                        }
                    }
                    ManagementPathField(title: "另存结果（可选）", path: $testOutput, selection: .save,
                                        suggestedName: "ocbridge-fake.json")
                    Button("运行离线模拟", systemImage: "play") {
                        if FileManager.default.fileExists(atPath: testOutput.managementTrimmed) {
                            confirmTestOverwrite = true
                        } else {
                            runScenario()
                        }
                    }
                    .disabled(scenario.isEmpty ||
                              (!stopAfter.managementTrimmed.isEmpty && !(Int(stopAfter.managementTrimmed).map { $0 >= 0 } ?? false)) ||
                              (!testOutput.managementTrimmed.isEmpty && !testOutput.managementTrimmed.hasPrefix("/")))
                }
                .padding(.top, 8)
            }
        }
    }

    private func inspect(_ arguments: [String]) {
        request.send({ try await client.command(arguments, useData: false) }) { details = $0 }
    }

    private func checkConfig() {
        inspect(["config", "validate", "--config=\(configPath)"])
    }

    private func diagnostics() {
        let configFlag = configPath.isEmpty ? [] : ["--config=\(configPath)"]
        request.send({
            try await client.command(["doctor"] + configFlag + targetDataFlag(status, client))
        }) { details = $0 }
    }

    private func loadScenarios() {
        request.send({ try await client.command(["fake", "list", "--json"], useData: false) }) { output in
            let choices = managementObject(output)["scenarios"] as? [String] ?? []
            scenarios = choices
            if !choices.contains(scenario) { scenario = choices.first ?? "" }
        }
    }

    private func runScenario() {
        var args = ["fake", "run", "--scenario=\(scenario)", "--approval=\(testApproval)",
                    "--stop-intent=\(stopIntent)", "--json"]
        if !stopAfter.managementTrimmed.isEmpty { args.append("--stop-after-ms=\(stopAfter.managementTrimmed)") }
        if !testOutput.managementTrimmed.isEmpty { args.append("--out=\(testOutput.managementTrimmed)") }
        inspect(args)
    }

    private func copyLaunchArguments() {
        let arguments = managementText(["command": client.nodePath,
                                        "args": [client.cliPath, "mcp", "serve", "--data-dir", dataPath]])
        copy(arguments, showing: "已复制 MCP 客户端启动参数。\n\n\(arguments)")
    }

    private func copyForegroundCommand() {
        let shellArguments = [client.nodePath, client.cliPath, "daemon", "serve",
                              "--config", configPath, "--data-dir", dataPath]
        let command = shellArguments.map { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }
            .joined(separator: " ")
        copy(command, showing: "已复制前台调试命令。\n\n\(command)")
    }

    private func copy(_ text: String, showing message: String) {
        NSPasteboard.general.clearContents()
        if NSPasteboard.general.setString(text, forType: .string) {
            details = message
        }
    }

    private func migrate() {
        var arguments = ["config", "migrate", "--config=\(configPath)"] + targetDataFlag(status, client)
        if !migrationExecutable.managementTrimmed.isEmpty { arguments.append("--opencode=\(migrationExecutable.managementTrimmed)") }
        if !migrationProvider.managementTrimmed.isEmpty { arguments.append("--provider-config=\(migrationProvider.managementTrimmed)") }
        let command = arguments
        request.send({ try await client.command(command) }) { output in
            details = output
            onChanged()
        }
    }

    private func initialize() {
        var arguments = ["config", "init", "--out=\(outputPath.managementTrimmed)", "--backend", templateBackend]
        if templateBackend != "opencode" {
            let mode = templateBackend == "qoder" ? auth : "cli-login"
            arguments += ["--executable=\(executable.managementTrimmed)", "--model=\(firstModel.managementTrimmed)", "--auth", mode]
            if mode == "credential-file" { arguments.append("--auth-file=\(credential.managementTrimmed)") }
        }
        if overwrite { arguments.append("--force") }
        let command = arguments
        request.send({ try await client.command(command, useData: false) }) { details = $0 }
    }
}

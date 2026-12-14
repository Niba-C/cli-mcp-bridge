import AppKit
import SwiftUI

@MainActor
struct PanelView: View {
    @State private var client: BridgeClient
    @State private var status: BridgeStatus?
    @State private var statusError: String?
    @State private var notice: Notice?
    @State private var activity: Activity?
    @State private var needsRefresh = false
    @State private var selectedPage: Page = .overview
    @State private var targetRevision = 0
    @State private var launchSettings: LaunchSettings?
    @State private var confirmingForceStop = false

    init(client: BridgeClient) {
        _client = State(initialValue: client)
    }

    private enum Page: Hashable {
        case overview
        case backends
        case models
        case configuration
        case runs
        case approvals

        var title: String {
            switch self {
            case .overview: "概览"
            case .backends: "后端"
            case .models: "模型"
            case .configuration: "配置"
            case .runs: "任务"
            case .approvals: "审批"
            }
        }

        var symbol: String {
            switch self {
            case .overview: "square.grid.2x2"
            case .backends: "shippingbox"
            case .models: "cpu"
            case .configuration: "slider.horizontal.3"
            case .runs: "list.bullet.rectangle"
            case .approvals: "checkmark.shield"
            }
        }
    }

    private enum Activity {
        case refresh
        case service(BridgeAction, arguments: [String] = [])
        case probe(String)

        var label: String {
            switch self {
            case .refresh: "正在读取状态"
            case .service(.start, _): "正在启动服务"
            case .service(.stop, _): "正在停止服务"
            case .service(.restart, _): "正在重启服务"
            case let .probe(id): "正在检查 \(PanelView.backendName(id)) 版本"
            }
        }
    }

    private struct LaunchSettings: Identifiable {
        let action: BridgeAction
        let allowsOverrides: Bool
        var id: String { action.rawValue }
    }

    private struct Notice {
        let message: String
        let isError: Bool
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar.frame(width: 184)
            Divider()
            VStack(spacing: 0) {
                if selectedPage != .overview {
                    serviceFeedback
                        .padding(.horizontal, 24)
                }
                pageContent
                    .id(targetRevision)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Color(nsColor: .windowBackgroundColor))
        }
        .tint(.indigo)
        .task {
            if status == nil && statusError == nil && activity == nil {
                run(.refresh, clearNotice: false)
            }
        }
        .onChange(of: selectedPage) {
            if activity == nil { refreshStatus() }
        }
        .sheet(item: $launchSettings) { settings in
            LaunchSettingsView(settings: settings) { arguments in
                run(.service(settings.action, arguments: arguments))
            }
        }
        .alert("强制停止服务？", isPresented: $confirmingForceStop) {
            Button("取消", role: .cancel) {}
            Button("强制停止", role: .destructive) {
                run(.service(.stop, arguments: ["--force"]))
            }
        } message: {
            Text(Self.forceConsequences)
        }
    }

    private var sidebar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "point.3.connected.trianglepath.dotted")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.indigo)
                    .accessibilityHidden(true)
                Text("CLI MCP Bridge").font(.system(size: 13, weight: .semibold))
                Spacer(minLength: 0)
            }
            .padding(14)
            Divider().padding(.horizontal, 12)
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    sidebarGroup("工作台", pages: [.overview, .runs, .approvals])
                    sidebarGroup("设置", pages: [.backends, .models, .configuration])
                }
                .padding(10)
            }
            sidebarFooter
        }
        .frame(maxHeight: .infinity)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private func sidebarGroup(_ title: String, pages: [Page]) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                .padding(.leading, 9)
                .accessibilityAddTraits(.isHeader)
            ForEach(pages, id: \.self) { sidebarRow($0) }
        }
    }

    private func sidebarRow(_ page: Page) -> some View {
        Button { selectedPage = page } label: {
            HStack(spacing: 9) {
                Image(systemName: page.symbol).frame(width: 17)
                    .foregroundStyle(selectedPage == page ? Color.indigo : .secondary)
                Text(page.title).foregroundStyle(.primary)
                Spacer(minLength: 0)
            }
                .font(.callout)
                .padding(.horizontal, 9)
                .frame(height: 34)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background {
                    if selectedPage == page {
                        RoundedRectangle(cornerRadius: 7).fill(.indigo.opacity(0.16))
                    }
                }
                .contentShape(.rect(cornerRadius: 7))
        }
        .buttonStyle(.plain)
        .fontWeight(selectedPage == page ? .semibold : .regular)
        .accessibilityAddTraits(selectedPage == page ? .isSelected : [])
        .accessibilityIdentifier("navigation.\(page.title)")
    }

    private var sidebarFooter: some View {
        VStack(spacing: 0) {
            Divider()
            HStack(spacing: 7) {
                Circle()
                    .fill(serviceColor)
                    .frame(width: 7, height: 7)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("后台服务").font(.caption).foregroundStyle(.secondary)
                    Text(serviceLabel).font(.caption.weight(.semibold)).lineLimit(1).help(serviceLabel)
                }
                Spacer(minLength: 0)
                Menu {
                    Button("刷新服务状态", systemImage: "arrow.clockwise") {
                        run(.refresh, clearNotice: false)
                    }
                    .disabled(activity != nil)
                    if let path = status?.configFile {
                        Button("显示配置文件", systemImage: "doc.text") { reveal(path) }
                    }
                    if let path = status?.dataDir {
                        Button("显示数据目录", systemImage: "folder") { reveal(path) }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .accessibilityLabel("服务操作")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            if selectedPage != .overview && status?.state == "stopped" && statusError == nil {
                Button("启动服务", systemImage: "play.fill") { run(.service(.start)) }
                    .buttonStyle(.borderedProminent)
                    .disabled(activity != nil)
                    .frame(maxWidth: .infinity)
                    .padding(.bottom, 12)
            }
        }
    }

    @ViewBuilder
    private var pageContent: some View {
        switch selectedPage {
        case .overview:
            overview
        case .backends:
            BackendManagementView(client: client, status: status, onChanged: refreshStatus)
        case .models:
            ModelManagementView(client: client, status: status, onChanged: refreshStatus)
        case .configuration:
            ConfigurationManagementView(client: client, status: status,
                                        onTargetChanged: changeTarget, onChanged: refreshStatus)
        case .runs:
            RunManagementView(client: client, status: status, waitingForService: waitingForService, onChanged: refreshStatus)
        case .approvals:
            ApprovalManagementView(client: client, status: status, waitingForService: waitingForService, refreshStatus: refreshStatus)
        }
    }

    private var overview: some View {
        VStack(spacing: 0) {
            header
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    serviceOverview

                    if let notice {
                        message(
                            notice.message,
                            icon: notice.isError ? "exclamationmark.circle" : "checkmark.circle",
                            color: notice.isError ? .red : .green
                        )
                    }
                    if let statusError {
                        message(statusError, icon: "exclamationmark.triangle", color: .orange)
                    }

                    if let status {
                        if statusError != nil {
                            Text("上次读取的状态")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                        if let configError = status.configError {
                            message(configError, icon: "exclamationmark.triangle", color: .orange)
                        }
                        ForEach(warnings(for: status), id: \.self) { warning in
                            message(warning, icon: "exclamationmark.triangle", color: .orange)
                        }
                        backends(status)
                        configuration(status)
                    }
                }
                .padding(24)
                .frame(maxWidth: 1080)
                .frame(maxWidth: .infinity, alignment: .top)
            }
            .background(Color(nsColor: .windowBackgroundColor))
        }
    }

    @ViewBuilder
    private var serviceFeedback: some View {
        if waitingForService {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(activity?.label ?? "正在读取状态")
                Spacer()
            }
            .font(.callout)
            .padding(.vertical, 8)
        }
        if let statusError {
            message(statusError, icon: "exclamationmark.triangle", color: .orange)
                .padding(.top, 12)
        }
        if let notice {
            message(
                notice.message,
                icon: notice.isError ? "exclamationmark.circle" : "checkmark.circle",
                color: notice.isError ? .red : .green
            )
            .padding(.top, 12)
        }
    }

    private var waitingForService: Bool {
        if case let .service(action, _) = activity, action != .stop { return true }
        return status == nil && statusError == nil
    }

    private var header: some View {
        ManagementPageHeader(title: "概览") {
            if statusError == nil {
                switch status?.state {
                case "stopped":
                    Button {
                        run(.service(.start))
                    } label: {
                        Label("启动服务", systemImage: "play.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(activity != nil)
                case "running":
                    Button {
                        run(.service(.restart))
                    } label: {
                        Label("重启", systemImage: "arrow.counterclockwise")
                    }
                    .buttonStyle(.bordered)
                    .disabled(activity != nil)

                    Button {
                        run(.service(.stop))
                    } label: {
                        Label("停止", systemImage: "stop.fill")
                    }
                    .buttonStyle(.bordered)
                    .disabled(activity != nil)
                default:
                    EmptyView()
                }
            }

            Button {
                run(.refresh)
            } label: {
                Label("刷新", systemImage: "arrow.clockwise")
            }
            .buttonStyle(.bordered)
            .keyboardShortcut("r", modifiers: .command)
            .disabled(activity != nil)

            if statusError == nil, let state = status?.state,
               state == "running" || (state == "stopped" && canOverrideOpenCode) {
                advancedActions(state)
            }
        }
        .controlSize(.large)
    }

    private var canOverrideOpenCode: Bool {
        status?.backends.contains { $0.id == "opencode" && $0.enabled } == true
    }

    private func advancedActions(_ serviceState: String) -> some View {
        ManagementMoreMenu(label: "高级服务操作") {
            if serviceState == "stopped" {
                Button("启动选项…") {
                    launchSettings = LaunchSettings(action: .start, allowsOverrides: true)
                }
            } else {
                Button("重启选项…") {
                    launchSettings = LaunchSettings(action: .restart, allowsOverrides: canOverrideOpenCode)
                }
                Divider()
                Button("强制停止…", role: .destructive) {
                    confirmingForceStop = true
                }
            }
        }
        .disabled(activity != nil)
    }

    private var serviceOverview: some View {
        surface {
            HStack(alignment: .center, spacing: 24) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(serviceColor)
                            .frame(width: 8, height: 8)
                            .accessibilityHidden(true)
                        Text(serviceLabel)
                            .font(.title2.weight(.semibold))
                    }
                    if let activity {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text(activity.label)
                                .foregroundStyle(.secondary)
                        }
                        .font(.callout)
                    } else if statusError == nil, let status {
                        if status.restartRequired == true {
                            Label("配置有改动，重启后生效", systemImage: "exclamationmark.circle")
                                .font(.callout)
                                .foregroundStyle(Color(nsColor: .systemOrange))
                        } else if let backend = status.loadedDefaultBackend ?? status.defaultBackend {
                            Text("默认后端 \(Self.backendName(backend))")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                Spacer(minLength: 0)
                if statusError == nil, status?.state == "running", let status {
                    Button {
                        selectedPage = .runs
                    } label: {
                        metric("运行任务", value: String(activeRunCount(status)))
                    }
                    .help("打开任务")
                    Button {
                        selectedPage = .approvals
                    } label: {
                        metric("待审批", value: status.pendingApprovals.map { String($0) } ?? "—")
                    }
                    .help("打开审批")
                }
            }
            .padding(20)
        }
    }

    private var serviceLabel: String {
        if statusError != nil { return "状态读取失败" }
        switch status?.state {
        case "running": return "服务运行中"
        case "stopped": return "服务已停止"
        case "unavailable": return "暂时无法连接服务"
        case nil: return "正在读取服务状态"
        default: return "服务状态未知"
        }
    }

    private var serviceColor: Color {
        if statusError != nil { return .orange }
        switch status?.state {
        case "running": return .green
        case "unavailable": return .orange
        default: return .secondary
        }
    }

    private func metric(_ label: String, value: String) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            Text(value)
                .font(.title2.weight(.semibold))
                .monospacedDigit()
            Text(label)
                .font(.callout)
                .foregroundStyle(.secondary)
        }
        .frame(minWidth: 66, alignment: .trailing)
        .accessibilityElement(children: .combine)
    }

    private func backends(_ status: BridgeStatus) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("后端")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            if status.backends.isEmpty {
                Text("暂无后端配置")
                    .foregroundStyle(.secondary)
            } else {
                surface {
                    VStack(spacing: 0) {
                        HStack(spacing: 16) {
                            columnLabel("后端状态")
                                .frame(width: 150, alignment: .leading)
                            columnLabel("默认模型")
                                .frame(maxWidth: .infinity, alignment: .leading)
                            columnLabel("版本")
                                .frame(width: 135, alignment: .leading)
                            Spacer()
                                .frame(width: 85)
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 10)

                        ForEach(status.backends) { backend in
                            Divider()
                            backendRow(backend)
                        }
                    }
                }
            }
        }
    }

    private func backendRow(_ backend: BridgeBackend) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(Self.backendName(backend.id))
                            .font(.headline)
                        if status?.state == "running", status?.loadedDefaultBackend == backend.id {
                            Text("当前默认")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                    Text(backendLabel(backend))
                        .font(.callout)
                        .foregroundStyle(backend.runtimeState == "running" && backend.loaded == true ? Color.green : .secondary)
                }
                .frame(width: 150, alignment: .leading)

                VStack(alignment: .leading, spacing: 6) {
                    Text(backend.defaultModel ?? "—")
                        .font(.system(.callout, design: .monospaced))
                        .textSelection(.enabled)
                    if !backend.allowedModels.isEmpty,
                       backend.allowedModels.count > 1 || backend.allowedModels.first != backend.defaultModel {
                        DisclosureGroup("允许的模型") {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(backend.allowedModels, id: \.self) { model in
                                    Text(model)
                                        .font(.system(.caption, design: .monospaced))
                                        .textSelection(.enabled)
                                }
                            }
                            .padding(.top, 4)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 4) {
                    if let runningVersion = backend.runningVersion {
                        Text("运行 \(runningVersion)")
                    }
                    if backend.configured {
                        Text(backend.probeVersionLabel)
                            .foregroundStyle(backend.recentProbeFailed == true ? Color.orange : .secondary)
                            .accessibilityIdentifier("overview.version.\(backend.id)")
                    }
                }
                .font(.system(.callout, design: .monospaced))
                .frame(width: 135, alignment: .leading)

                Button("检查版本") {
                    run(.probe(backend.id))
                }
                .buttonStyle(.bordered)
                .disabled(activity != nil || statusError != nil || !backend.configured)
                .accessibilityLabel("检查 \(Self.backendName(backend.id)) 版本")
                .accessibilityIdentifier("overview.probe.\(backend.id)")
                .frame(width: 85, alignment: .trailing)
            }
            if !backend.differences.isEmpty {
                Label(backend.differences.joined(separator: " · "), systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(Color(nsColor: .systemOrange))
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
    }

    private func configuration(_ status: BridgeStatus) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("本机配置")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            surface {
                VStack(alignment: .leading, spacing: 11) {
                    if let path = status.configFile {
                        pathRow("配置文件", path: path)
                    }
                    if let path = status.loadedConfigPath, path != status.configFile {
                        pathRow("已加载的配置", path: path)
                    }
                    if let path = status.dataDir {
                        pathRow("数据目录", path: path)
                    }
                    if let epoch = status.serviceEpoch {
                        LabeledContent("服务代际", value: String(epoch))
                    }
                    if let isolation = status.controlChannelIsolation {
                        LabeledContent("控制通道隔离", value: isolation == "enforced" ? "已启用" : "未验证")
                    }
                }
                .font(.callout)
                .padding(18)
            }
        }
    }

    private func pathRow(_ title: String, path: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(title)
                .foregroundStyle(.secondary)
                .frame(width: 84, alignment: .leading)
            Text(path)
                .font(.system(.callout, design: .monospaced))
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
                .help(path)
            Spacer()
            Button {
                reveal(path)
            } label: {
                Image(systemName: "folder")
            }
            .buttonStyle(.borderless)
            .help("在访达中显示\(title)")
            .accessibilityLabel("在访达中显示\(title)")
        }
    }

    private func columnLabel(_ label: String) -> some View {
        Text(label)
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
    }

    private func surface<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color(nsColor: .separatorColor).opacity(0.65))
                    .allowsHitTesting(false)
            }
    }

    private func message(_ text: String, icon: String, color: Color) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon)
                .foregroundStyle(color)
                .accessibilityHidden(true)
            Text(text)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .font(.callout)
        .padding(12)
        .background(color.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private func reveal(_ path: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    private nonisolated static func backendName(_ id: String) -> String {
        switch id {
        case "opencode": "OpenCode"
        case "codebuddy": "CodeBuddy"
        case "qoder": "Qoder"
        default: id
        }
    }

    private func backendLabel(_ backend: BridgeBackend) -> String {
        if !backend.configured { return "未配置" }
        if !backend.enabled { return backend.loaded == true ? "已加载 · 配置禁用" : "已禁用" }
        if status?.state == "stopped" { return "已启用 · 待加载" }
        switch backend.loaded {
        case true?:
            switch backend.runtimeState {
            case "running": return "已运行"
            case "stopped": return "已加载 · 已停止"
            default: return "已加载 · 待运行"
            }
        case false?: return "已启用 · 未加载"
        case nil: return "已启用 · 加载状态未知"
        }
    }

    private func activeRunCount(_ status: BridgeStatus) -> Int {
        status.activeRunIds?.count ?? (status.activeRunId == nil ? 0 : 1)
    }

    private func warnings(for status: BridgeStatus) -> [String] {
        var seen = Set<String>()
        return status.warnings.filter { warning in
            warning != status.configError
                && !(status.state == "stopped" && warning.hasPrefix("服务未运行："))
                && seen.insert(warning).inserted
        }
    }

    private func refreshStatus() {
        if activity != nil {
            needsRefresh = true
            return
        }
        run(.refresh, clearNotice: false)
    }

    private func changeTarget(configPath: String, dataPath: String) {
        guard client.configPath != configPath || client.dataPath != dataPath else { return }
        targetRevision += 1
        client = BridgeClient(
            nodePath: client.nodePath,
            cliPath: client.cliPath,
            configPath: configPath,
            dataPath: dataPath
        )
        status = nil
        statusError = nil
        activity = nil
        needsRefresh = false
        run(.refresh)
    }

    private func run(_ next: Activity, clearNotice: Bool = true) {
        guard activity == nil else { return }
        activity = next
        if clearNotice { notice = nil }
        let selectedClient = client
        let revision = targetRevision
        Task {
            await execute(next, using: selectedClient, revision: revision)
        }
    }

    private func execute(_ next: Activity, using selectedClient: BridgeClient, revision: Int) async {
        guard targetRevision == revision else { return }
        defer {
            if targetRevision == revision {
                activity = nil
                if needsRefresh {
                    needsRefresh = false
                    refreshStatus()
                }
            }
        }

        let result = await perform(next, using: selectedClient)
        guard targetRevision == revision else { return }
        if let result { notice = result }

        do {
            let snapshot = try await selectedClient.status()
            guard targetRevision == revision else { return }
            status = snapshot
            statusError = nil
        } catch {
            guard targetRevision == revision else { return }
            statusError = error.localizedDescription
        }
    }

    private func perform(_ next: Activity, using selectedClient: BridgeClient) async -> Notice? {
        do {
            switch next {
            case .refresh:
                return nil
            case let .service(action, arguments):
                let output = if arguments.isEmpty {
                    try await selectedClient.perform(action)
                } else {
                    try await selectedClient.command([action.rawValue] + arguments, useConfig: action != .stop)
                }
                return Notice(message: output, isError: false)
            case let .probe(id):
                let result = try await selectedClient.probe(backendID: id)
                return Notice(message: result.message, isError: result.version == nil)
            }
        } catch {
            return Notice(message: error.localizedDescription, isError: true)
        }
    }

    private static let forceConsequences = "会取消排队任务、结束待批审批，并尝试停止运行中的任务。"

    private struct LaunchSettingsView: View {
        let settings: LaunchSettings
        let submit: ([String]) -> Void

        @Environment(\.dismiss) private var dismiss
        @State private var executable = ""
        @State private var providerConfig = ""
        @State private var forceRestart = false
        @State private var confirmingForceRestart = false

        private var actionLabel: String {
            settings.action == .start ? "启动" : "重启"
        }

        private var pathsAreValid: Bool {
            [executable.managementTrimmed, providerConfig.managementTrimmed].allSatisfy {
                $0.isEmpty || $0.hasPrefix("/")
            }
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                Text("\(actionLabel)选项")
                    .font(.title2.weight(.semibold))
                if settings.allowsOverrides {
                    ManagementPathField(title: "OpenCode 可执行文件", path: $executable)
                    ManagementPathField(title: "供应商配置文件", path: $providerConfig)
                    Text("使用绝对路径。留空的项目沿用当前配置，填写的项目仅本次生效。")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                if settings.action == .restart {
                    Toggle("强制重启", isOn: $forceRestart)
                }
                Divider()
                HStack {
                    Spacer()
                    Button("取消") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                    Button(actionLabel) {
                        if forceRestart { confirmingForceRestart = true } else { perform() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!pathsAreValid)
                    .keyboardShortcut(.defaultAction)
                }
            }
            .padding(24)
            .frame(width: 460)
            .alert("强制重启服务？", isPresented: $confirmingForceRestart) {
                Button("取消", role: .cancel) {}
                Button("强制重启", role: .destructive, action: perform)
            } message: {
                Text(PanelView.forceConsequences)
            }
        }

        private func perform() {
            var arguments: [String] = []
            if !executable.managementTrimmed.isEmpty {
                arguments.append("--opencode=\(executable.managementTrimmed)")
            }
            if !providerConfig.managementTrimmed.isEmpty {
                arguments.append("--provider-config=\(providerConfig.managementTrimmed)")
            }
            if forceRestart { arguments.append("--force") }
            dismiss()
            submit(arguments)
        }
    }
}

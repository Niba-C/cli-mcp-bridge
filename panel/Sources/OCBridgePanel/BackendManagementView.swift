import AppKit
import SwiftUI

private struct BackendListing: Decodable {
    let backends: [BridgeBackend]
    let defaultBackend: String?
    let loadedDefaultBackend: String?
    let state: String
}

struct BackendDetail: Decodable {
    let id: String
    let configured: Bool
    let executable: String?
    let providerConfigFile: String?
    let authMode: String?
    let authFile: String?
    let approvals: ApprovalMode?
    let probe: BackendProbe?

    struct ApprovalMode: Decodable {
        let mode: String
    }
}

struct BackendProbe: Decodable {
    let online: Bool?
    let models: Catalog?

    struct Catalog: Decodable {
        let available: [String]?
    }
}

@MainActor
struct BackendManagementView: View {
    let client: BridgeClient
    let status: BridgeStatus?
    var onChanged: () -> Void = {}

    @State private var listing: BackendListing?
    @State private var detail: BackendDetail?
    @State private var selected = "opencode"
    @State private var sheet: BackendSheet?
    @State private var pending: String?
    @State private var notice: String?
    @State private var errorMessage: String?

    private enum BackendSheet: String, Identifiable {
        case configure, disable, approvals
        var id: String { rawValue }
    }

    init(client: BridgeClient, status: BridgeStatus?, onChanged: @escaping () -> Void = {}) {
        self.client = client
        self.status = status
        self.onChanged = onChanged
        _selected = State(initialValue: status?.defaultBackend ?? "opencode")
    }

    private var backends: [BridgeBackend] { listing?.backends ?? status?.backends ?? [] }
    private var defaultID: String? {
        if let listing { return listing.defaultBackend }
        return status?.defaultBackend
    }
    private var loadedDefaultID: String? {
        if let listing { return listing.loadedDefaultBackend }
        return status?.loadedDefaultBackend
    }
    private var serviceState: String? { listing?.state ?? status?.state }
    private var selection: BridgeBackend? { backends.first { $0.id == selected } }

    var body: some View {
        VStack(spacing: 0) {
            ManagementPageHeader(title: "后端") {
                Button("刷新", systemImage: "arrow.clockwise", action: refresh)
                    .disabled(pending != nil)
                if let selection, detail?.id == selection.id {
                    Button(selection.configured ? "编辑配置…" : "配置后端…", systemImage: "slider.horizontal.3") {
                        sheet = .configure
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(pending != nil)
                    .help(managementBackendName(selection.id))
                }
            }
            Divider()
            ScrollView {
                backendContent
            }
        }
        .task { if listing == nil { await readBackends() } }
        .sheet(item: $sheet) { request in
            if let backend = selection, let detail, detail.id == backend.id {
                switch request {
                case .configure:
                    BackendConfigurationForm(detail: detail) { flags in
                        try await change(["configure", backend.id] + flags, label: "保存后端配置")
                    }
                case .disable:
                    DisableBackendForm(
                        backendName: managementBackendName(backend.id),
                        needsReplacement: defaultID == backend.id,
                        replacements: backends.filter { $0.id != backend.id && $0.enabled }.map(\.id)
                    ) { replacement in
                        let flags = replacement.map { ["--replacement", $0] } ?? []
                        try await change(["disable", backend.id] + flags, label: "停用后端")
                    }
                case .approvals:
                    BackendApprovalForm(backend: detail) { value in
                        try await change(["approvals", backend.id, value], label: "保存审批模式")
                    }
                }
            }
        }
    }

    private var backendContent: some View {
        VStack(alignment: .leading, spacing: 18) {
            ManagementActionFeedback(pending: pending, notice: notice, errorMessage: errorMessage)

            if let defaultID {
                HStack(spacing: 8) {
                    Label("新会话默认：\(managementBackendName(defaultID))", systemImage: "star")
                    if let loadedDefaultID, loadedDefaultID != defaultID {
                        Text("当前生效：\(managementBackendName(loadedDefaultID))")
                            .foregroundStyle(.orange)
                    }
                }
                .font(.callout)
                .foregroundStyle(.secondary)
            }

            if backends.isEmpty, pending == nil, errorMessage == nil {
                ContentUnavailableView("暂无后端", systemImage: "terminal")
            }
            ForEach(backends) { backend in row(backend) }
            if let backend = selection, let detail, detail.id == backend.id {
                details(backend, detail)
            }
        }
        .padding(24)
        .frame(maxWidth: 1050)
        .frame(maxWidth: .infinity, alignment: .top)
    }

    private func row(_ backend: BridgeBackend) -> some View {
        Button {
            select(backend.id)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: backend.id == "opencode" ? "terminal" : backend.id == "codebuddy" ? "sparkles" : "chevron.left.forwardslash.chevron.right")
                    .font(.headline)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 34, height: 34)
                    .background(Color.accentColor.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(managementBackendName(backend.id)).font(.headline)
                        if backend.id == defaultID { ManagementBadge(title: "默认", tint: .accentColor) }
                    }
                    if let model = backend.defaultModel {
                        Text(model).font(.callout).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer()
                if backend.configured {
                    Text(backend.probeVersionLabel)
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(backend.recentProbeFailed == true ? Color.orange : .secondary)
                        .accessibilityIdentifier("backends.version.\(backend.id)")
                }
                if !backend.configured {
                    ManagementBadge(title: "未配置", tint: .secondary)
                } else {
                    ManagementBadge(title: backend.enabled ? "已启用" : "已停用", tint: backend.enabled ? .green : .secondary)
                }
                Image(systemName: selected == backend.id ? "chevron.down" : "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 11))
            .overlay {
                RoundedRectangle(cornerRadius: 11).strokeBorder(
                    selected == backend.id ? Color.accentColor.opacity(0.60) : Color(nsColor: .separatorColor).opacity(0.45)
                )
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected == backend.id ? .isSelected : [])
        .accessibilityIdentifier("backend.\(backend.id)")
        .disabled(pending != nil)
    }

    private func details(_ backend: BridgeBackend, _ detail: BackendDetail) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                if backend.configured {
                    LabeledContent("运行状态", value: runtimeLabel(backend.runtimeState))
                    if serviceState == "running" {
                        LabeledContent("加载状态", value: backend.loaded.map { $0 ? "已加载" : "重启后应用" } ?? "未知")
                    }
                    LabeledContent("CLI 程序") {
                        Text(detail.executable ?? "未登记").textSelection(.enabled)
                    }
                    LabeledContent("登记版本", value: backend.configuredVersion ?? "—")
                    if let runningVersion = backend.runningVersion {
                        LabeledContent("实际运行版本", value: runningVersion)
                    }
                    LabeledContent("本地版本检查") {
                        VStack(alignment: .trailing, spacing: 3) {
                            Text(backend.recentProbeVersion ?? backend.probeVersionLabel)
                                .accessibilityIdentifier("backend.detail.version.\(backend.id)")
                            if let date = backend.recentProbeCheckedAt {
                                Text(managementTime(date)).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    if let providerConfigFile = detail.providerConfigFile {
                        LabeledContent("供应商配置") { Text(providerConfigFile).textSelection(.enabled) }
                    }
                    if let authMode = detail.authMode {
                        LabeledContent("认证方式", value: authMode == "cli-login" ? "CLI 登录" : "凭据文件")
                    }
                    if let authFile = detail.authFile {
                        LabeledContent("凭据文件") { Text(authFile).textSelection(.enabled) }
                    }
                    if let approvals = detail.approvals {
                        LabeledContent("审批模式", value: approvals.mode == "platform_auto" ? "平台自动审批" : "本机审批（规则或逐项）")
                    }
                    if let probe = detail.probe, probe.online == true, let models = probe.models?.available {
                        LabeledContent("在线目录", value: "\(models.count) 个模型")
                    }
                    if !backend.differences.isEmpty {
                        ForEach(backend.differences, id: \.self) { difference in
                            Label(difference, systemImage: "arrow.clockwise.circle")
                                .foregroundStyle(.orange)
                        }
                    }
                    Divider()
                }
                if backend.configured {
                    HStack {
                        Button(backend.enabled ? "停用…" : "启用") {
                            if backend.enabled { sheet = .disable }
                            else { beginChange(["enable", backend.id], label: "启用后端") }
                        }
                        if backend.enabled, backend.id != defaultID {
                            Button("设为默认") { beginChange(["default", backend.id], label: "设置默认后端") }
                        }
                        Button("检查本地版本") { beginProbe(backend.id, online: false) }
                            .accessibilityIdentifier("backend.probe.\(backend.id)")
                        if backend.id != "opencode" {
                            ManagementMoreMenu(label: "更多后端操作") {
                                Button("查询在线模型目录") { beginProbe(backend.id, online: true) }
                                Button("审批模式…") { sheet = .approvals }
                            }
                        }
                    }
                    .disabled(pending != nil)
                }
            }
            .padding(8)
        } label: {
            Text(managementBackendName(backend.id)).font(.headline)
        }
    }

    private func runtimeLabel(_ value: String) -> String {
        switch value {
        case "running": "已启动"
        case "stopped": "已退出"
        case "not_started": "等待首次任务"
        default: "未知"
        }
    }

    private func refresh() { Task { await readBackends() } }

    private func readBackends() async {
        guard pending == nil else { return }
        pending = "正在读取后端"
        errorMessage = nil
        defer { pending = nil }
        do { try await reload() }
        catch { errorMessage = error.localizedDescription }
    }

    private func reload() async throws {
        let output = try await client.command(["backends", "list", "--json"], useConfig: true)
        let updated = try JSONDecoder().decode(BackendListing.self, from: Data(output.utf8))
        listing = updated
        if !updated.backends.contains(where: { $0.id == selected }) {
            selected = updated.defaultBackend ?? updated.backends.first?.id ?? "opencode"
        }
        try await readDetail(selected)
    }

    private func readDetail(_ id: String) async throws {
        let output = try await client.command(["backends", "show", id, "--json"], useConfig: true)
        detail = try JSONDecoder().decode(BackendDetail.self, from: Data(output.utf8))
    }

    private func select(_ id: String) {
        guard selected != id, pending == nil else { return }
        selected = id
        detail = nil
        notice = nil
        errorMessage = nil
        pending = "正在读取 \(managementBackendName(id))"
        Task {
            defer { pending = nil }
            do { try await readDetail(id) }
            catch { errorMessage = error.localizedDescription }
        }
    }

    private func beginChange(_ arguments: [String], label: String) {
        Task {
            do { try await change(arguments, label: label) }
            catch { errorMessage = error.localizedDescription }
        }
    }

    private func change(_ arguments: [String], label: String) async throws {
        guard pending == nil else { return }
        pending = label
        notice = nil
        errorMessage = nil
        defer { pending = nil }
        notice = try await client.command(["backends"] + arguments, useConfig: true)
        onChanged()
        do { try await reload() }
        catch { errorMessage = error.localizedDescription }
    }

    private func beginProbe(_ id: String, online: Bool) {
        Task {
            guard pending == nil else { return }
            pending = online ? "正在查询在线目录" : "正在检查本地版本"
            notice = nil
            errorMessage = nil
            defer { pending = nil }
            do {
                if online {
                    notice = try await client.command(["backends", "probe", id, "--online"], useConfig: true)
                } else {
                    let result = try await client.probe(backendID: id)
                    if result.version == nil { errorMessage = result.message }
                    else { notice = result.message }
                }
            } catch {
                errorMessage = error.localizedDescription
            }
            onChanged()
            do { try await reload() }
            catch { if errorMessage == nil { errorMessage = error.localizedDescription } }
        }
    }
}

@MainActor
private struct BackendConfigurationForm: View {
    let detail: BackendDetail
    let save: ([String]) async throws -> Void

    @State private var executable: String
    @State private var provider: String
    @State private var authMode: String
    @State private var authFile: String
    @State private var model = ""
    @State private var refreshRegisteredVersion = false
    @State private var saving = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    init(detail: BackendDetail, save: @escaping ([String]) async throws -> Void) {
        self.detail = detail
        self.save = save
        _executable = State(initialValue: detail.executable ?? "")
        _provider = State(initialValue: detail.providerConfigFile ?? "")
        _authMode = State(initialValue: detail.id == "qoder" ? detail.authMode ?? "cli-login" : "cli-login")
        _authFile = State(initialValue: detail.authFile ?? "")
    }

    private var canSave: Bool {
        !executable.isEmpty && (detail.configured || !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) &&
            (detail.id == "opencode" || authMode != "credential-file" || !authFile.isEmpty)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("配置 \(managementBackendName(detail.id))").font(.title2.weight(.semibold))
            Form {
                ManagementFileField("CLI 程序", path: $executable)
                if detail.id == "opencode" {
                    ManagementFileField("供应商配置", path: $provider)
                    if detail.configured, executable == detail.executable {
                        Toggle("重新探测并更新登记版本", isOn: $refreshRegisteredVersion)
                    }
                } else {
                    Picker("认证方式", selection: $authMode) {
                        Text("CLI 登录").tag("cli-login")
                        if detail.id == "qoder" { Text("凭据文件").tag("credential-file") }
                    }
                    if authMode == "credential-file" {
                        ManagementFileField("凭据文件", path: $authFile)
                    }
                }
                if !detail.configured {
                    TextField("默认模型", text: $model, prompt: Text(detail.id == "opencode" ? "provider/model" : "后端原生模型 ID"))
                }
            }
            .disabled(saving)
            ManagementActionFeedback(pending: saving ? "正在校验并保存配置" : nil, notice: nil, errorMessage: errorMessage)
            HStack {
                Spacer()
                Button("取消", role: .cancel) { dismiss() }.disabled(saving)
                Button("保存") { submit() }.buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction).disabled(saving || !canSave)
            }
        }
        .padding(22)
        .frame(width: 580)
        .interactiveDismissDisabled(saving)
    }

    private func submit() {
        guard !saving, canSave else { return }
        var flags: [String] = []
        if executable != detail.executable || refreshRegisteredVersion { flags.append("--executable=\(executable)") }
        if detail.id == "opencode" {
            if !provider.isEmpty, provider != detail.providerConfigFile { flags.append("--provider-config=\(provider)") }
        } else if authMode != detail.authMode || (authMode == "credential-file" && authFile != detail.authFile) {
            flags += ["--auth", authMode]
            if authMode == "credential-file" { flags.append("--auth-file=\(authFile)") }
        }
        if !detail.configured { flags.append("--model=\(model.managementTrimmed)") }
        saving = true
        errorMessage = nil
        Task {
            defer { saving = false }
            do {
                try await save(flags)
                dismiss()
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

@MainActor
private struct DisableBackendForm: View {
    let backendName: String
    let needsReplacement: Bool
    let replacements: [String]
    let save: (String?) async throws -> Void

    @State private var replacement = ""
    @State private var saving = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("停用 \(backendName)").font(.title2.weight(.semibold))
            if needsReplacement {
                if replacements.isEmpty {
                    Text("请先启用另一后端，再停用默认后端。").foregroundStyle(.secondary)
                } else {
                    Picker("新的默认后端", selection: $replacement) {
                        Text("请选择").tag("")
                        ForEach(replacements, id: \.self) { Text(managementBackendName($0)).tag($0) }
                    }
                    .disabled(saving)
                }
            } else {
                Text("重启服务后生效。").foregroundStyle(.secondary)
            }
            ManagementActionFeedback(pending: saving ? "正在保存" : nil, notice: nil, errorMessage: errorMessage)
            HStack {
                Spacer()
                Button("取消", role: .cancel) { dismiss() }.disabled(saving)
                Button("停用", role: .destructive) {
                    saving = true
                    errorMessage = nil
                    Task {
                        defer { saving = false }
                        do {
                            try await save(needsReplacement ? replacement : nil)
                            dismiss()
                        } catch { errorMessage = error.localizedDescription }
                    }
                }
                .disabled(saving || (needsReplacement && replacement.isEmpty))
            }
        }
        .padding(22)
        .frame(width: 390)
        .interactiveDismissDisabled(saving)
    }
}

@MainActor
private struct BackendApprovalForm: View {
    let backend: BackendDetail
    let save: (String) async throws -> Void

    @State private var mode: String
    @State private var saving = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    init(backend: BackendDetail, save: @escaping (String) async throws -> Void) {
        self.backend = backend
        self.save = save
        _mode = State(initialValue: backend.approvals?.mode ?? "operator")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("\(managementBackendName(backend.id)) 审批模式").font(.title2.weight(.semibold))
            Picker("审批方式", selection: $mode) {
                Text("本机逐次审批").tag("operator")
                if backend.id == "qoder" { Text("平台自动审批").tag("platform_auto") }
            }
            .disabled(saving)
            Text(mode == "platform_auto" ? "平台自行判断部分工具调用，判断结果写入审计记录。" : "需要授权的工具调用会进入本机待批列表。")
                .font(.callout).foregroundStyle(.secondary)
            ManagementActionFeedback(pending: saving ? "正在保存" : nil, notice: nil, errorMessage: errorMessage)
            HStack {
                Spacer()
                Button("取消", role: .cancel) { dismiss() }.disabled(saving)
                Button("保存") {
                    saving = true
                    errorMessage = nil
                    Task {
                        defer { saving = false }
                        do {
                            try await save(mode)
                            dismiss()
                        } catch { errorMessage = error.localizedDescription }
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(saving)
            }
        }
        .padding(22)
        .frame(width: 430)
        .interactiveDismissDisabled(saving)
    }
}

func managementBackendName(_ id: String) -> String {
    switch id {
    case "opencode": "OpenCode"
    case "codebuddy": "CodeBuddy"
    case "qoder": "Qoder"
    default: id
    }
}

func managementTime(_ value: String) -> String {
    let parser = ISO8601DateFormatter()
    parser.formatOptions.insert(.withFractionalSeconds)
    if let date = parser.date(from: value) { return date.formatted(date: .abbreviated, time: .shortened) }
    parser.formatOptions.remove(.withFractionalSeconds)
    return parser.date(from: value)?.formatted(date: .abbreviated, time: .shortened) ?? value
}

struct ManagementBadge: View {
    let title: String
    let tint: Color

    var body: some View {
        Text(title)
            .font(.caption.weight(.medium))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(tint.opacity(0.12), in: Capsule())
    }
}

struct ManagementActionFeedback: View {
    let pending: String?
    let notice: String?
    let errorMessage: String?

    var body: some View {
        if let pending {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(pending)
            }
            .font(.callout)
            .foregroundStyle(.secondary)
        }
        if let notice {
            Label(notice, systemImage: "checkmark.circle")
                .foregroundStyle(.green).textSelection(.enabled)
        }
        if let errorMessage {
            Label(errorMessage, systemImage: "exclamationmark.triangle")
                .foregroundStyle(.orange).textSelection(.enabled)
        }
    }
}

struct ManagementFileField: View {
    let label: String
    @Binding var path: String

    init(_ label: String, path: Binding<String>) {
        self.label = label
        _path = path
    }

    var body: some View {
        LabeledContent(label) {
            ManagementPathField(title: label, path: $path)
        }
    }
}

import SwiftUI

@MainActor
struct ApprovalRulesView: View {
    let client: BridgeClient
    let dataFlag: [String]
    let refreshToken: Int

    @StateObject private var action = ManagementRequest()
    @State private var rules = [ApprovalRule]()
    @State private var commandRules = [CommandApprovalRule]()
    @State private var workspaces = [RuleWorkspace]()
    @State private var isolationEnabled: Bool?
    @State private var reviewApprovalEnabled = false
    @State private var recent = [RuleActivity]()
    @State private var hasLoaded = false
    @State private var loadedScope: String?
    @State private var loading = false
    @State private var loadError: String?

    @State private var workspaceSelection = ""
    @State private var inheritGlobal = true
    @State private var legacyMiss = "ask"
    @State private var policyScope: String?

    @State private var backendID = "codebuddy"
    @State private var profile = "review"
    @State private var tool = "read"
    @State private var selector = "exact"
    @State private var effect = "allow"
    @State private var path = ""

    @State private var removal: RuleRemoval?
    @State private var showAdd = false

    private static let effectIDs = ["allow", "ask", "deny"]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ManagementRequestFeedback(request: action)
            if let loadError {
                Label(loadError, systemImage: "exclamationmark.circle")
                    .font(.callout)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }
            scopeSection
            if workspaceSelection.isEmpty {
                commonSection
            } else {
                policySection
            }
            rulesSection
            addSection
            recentSection
        }
        .task(id: loadKey) {
            await load()
        }
        .onChange(of: workspaceSelection) { _, value in
            policyScope = nil
            if let workspace = workspaces.first(where: { $0.workspaceId == value }) {
                inheritGlobal = workspace.inheritGlobal
                legacyMiss = normalizedLegacyMiss(workspace.legacyMiss)
            } else if value.isEmpty {
                inheritGlobal = true
                legacyMiss = "ask"
            }
        }
        .onChange(of: profile) { _, _ in normalizeSelection() }
        .onChange(of: backendID) { _, _ in normalizeSelection() }
        .alert(
            "撤销规则",
            isPresented: Binding(
                get: { removal != nil },
                set: { if !$0 { removal = nil } }
            ),
            presenting: removal
        ) { rule in
            Button("取消", role: .cancel) { removal = nil }
            Button("撤销", role: .destructive) {
                removal = nil
                removeRule(rule.id)
            }
        } message: { rule in
            Text(rule.label)
        }
    }

    private var loadKey: String {
        "\(refreshToken)|\(workspaceSelection)|\(dataFlag.joined(separator: ","))"
    }

    private var selectedWorkspace: RuleWorkspace? {
        workspaces.first { $0.workspaceId == workspaceSelection }
    }

    private var backendIDs: [String] {
        profile == "review" ? ["codebuddy"] : ["opencode", "codebuddy", "qoder"]
    }

    private var availableTools: [String] {
        profile == "review" ? ["read", "glob", "grep"] : ["write", "edit", "delete"]
    }

    private var canAddRule: Bool {
        guard !path.isEmpty, hasLoaded, !loading, loadedScope == workspaceSelection,
              workspaceSelection.isEmpty || selectedWorkspace?.profiles.contains(profile) == true else { return false }
        return availableTools.contains(tool) && (profile != "review" || backendID == "codebuddy")
    }

    private var emptyRulesText: String {
        workspaceSelection.isEmpty
            ? "当前没有全局规则。可在下方添加，或启用公共只读/搜索规则。"
            : "该工作区还没有规则。可在下方添加。"
    }

    private var scopeSection: some View {
        ManagementSection(title: "生效范围") {
            HStack(spacing: 10) {
                Picker("工作区", selection: $workspaceSelection) {
                    Text("全局（所有工作区）").tag("")
                    ForEach(workspaces) { workspace in
                        Text(workspace.name.isEmpty ? workspace.workspaceId : workspace.name)
                            .tag(workspace.workspaceId)
                    }
                }
                .disabled(action.active)
                Spacer()
                if loading {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("正在读取规则")
                }
                Button("刷新", systemImage: "arrow.clockwise") {
                    Task { @MainActor in await load() }
                }
                .buttonStyle(.bordered)
                .disabled(loading || action.active)
            }
            if let isolationEnabled {
                Label(
                    isolationEnabled ? "规则可用于隔离工作副本" : "启用工作区隔离后，规则才会生效",
                    systemImage: isolationEnabled ? "lock.shield" : "exclamationmark.shield"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            if hasLoaded, loadedScope == workspaceSelection {
                Toggle("由本机审批 CodeBuddy 审查模式的读取和搜索", isOn: Binding(
                    get: { reviewApprovalEnabled },
                    set: { setReviewApprovals($0) }
                ))
                .disabled(action.active || loading)
                if !workspaceSelection.isEmpty {
                    Text("全局只读审批开启时，取消继承的工作区仍会逐项询问未命中的请求。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var policySection: some View {
        ManagementSection(title: "工作区策略") {
            if let workspace = selectedWorkspace {
                HStack(spacing: 16) {
                    Toggle("继承全局规则", isOn: $inheritGlobal)
                    Picker("旧配置未命中", selection: $legacyMiss) {
                        Text("拒绝").tag("deny")
                        Text("询问").tag("ask")
                    }
                    .fixedSize()
                }
                HStack {
                    Spacer()
                    Button("保存工作区策略") { savePolicy() }
                        .buttonStyle(.borderedProminent)
                        .disabled(action.active || loading || loadedScope != workspace.workspaceId || !hasLoaded)
                }
            } else {
                Text("工作区信息不可用，请刷新后重试。")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var rulesSection: some View {
        ManagementSection(title: "规则列表") {
            if !hasLoaded {
                if loadError == nil {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("正在读取规则")
                } else {
                    Text("规则未读取。")
                        .foregroundStyle(.secondary)
                }
            } else if rules.isEmpty && commandRules.isEmpty {
                Text(emptyRulesText)
                    .foregroundStyle(.secondary)
            } else {
                VStack(spacing: 0) {
                    ForEach(rules) { rule in
                        ruleRow(rule)
                            .padding(.vertical, 6)
                        if rule.id != rules.last?.id {
                            Divider()
                        }
                    }
                    ForEach(commandRules) { rule in
                        if !rules.isEmpty || rule.id != commandRules.first?.id { Divider() }
                        commandRuleRow(rule).padding(.vertical, 6)
                    }
                }
            }
        }
    }

    private func ruleRow(_ rule: ApprovalRule) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            effectBadge(rule.effect)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(backendLabel(rule.backendId)) · \(profileLabel(rule.profile)) · \(toolLabel(rule.tool))")
                    .font(.callout.weight(.semibold))
                HStack(spacing: 5) {
                    Text(selectorLabel(rule.selector))
                    Text(rule.path)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Text(scopeLabel(rule))
                .font(.caption2)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(.quaternary, in: Capsule())
            ruleMenu(rule)
        }
    }

    private func commandRuleRow(_ rule: CommandApprovalRule) -> some View {
        let label = "\(backendLabel(rule.backendId)) · \(profileLabel(rule.profile)) · 登记命令"
        return HStack(spacing: 10) {
            effectBadge("allow")
            VStack(alignment: .leading, spacing: 3) {
                Text(rule.commandId).font(.callout.weight(.semibold))
                Text(label).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button("撤销…", role: .destructive) {
                removal = RuleRemoval(id: rule.ruleId, label: "\(label)\n\(rule.commandId)")
            }
            .disabled(action.active)
        }
    }

    private func effectBadge(_ effect: String) -> some View {
        Text(effectLabel(effect))
            .font(.caption.weight(.semibold))
            .foregroundStyle(effectColor(effect))
            .frame(minWidth: 44)
            .padding(.vertical, 2)
            .background(effectColor(effect).opacity(0.14), in: Capsule())
    }

    private func ruleMenu(_ rule: ApprovalRule) -> some View {
        Menu {
            ForEach(Self.effectIDs, id: \.self) { value in
                Button {
                    changeEffect(rule, to: value)
                } label: {
                    Text(value == rule.effect
                         ? "当前：\(effectLabel(value))"
                         : "改为\(effectLabel(value))")
                }
                .disabled(value == rule.effect)
            }
            Divider()
            Button("撤销规则…", role: .destructive) {
                removal = RuleRemoval(id: rule.ruleId, label: "\(scopeLabel(rule)) · \(backendLabel(rule.backendId)) · \(toolLabel(rule.tool))\n\(rule.path)")
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .disabled(action.active)
        .help("修改或撤销规则")
    }

    private var addSection: some View {
        DisclosureGroup(workspaceSelection.isEmpty ? "添加通用规则" : "添加工作区规则", isExpanded: $showAdd) {
            addForm
                .padding(.top, 10)
        }
    }

    private var addForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Picker("后端", selection: $backendID) {
                    ForEach(backendIDs, id: \.self) { id in
                        Text(backendLabel(id)).tag(id)
                    }
                }
                Picker("范围", selection: $profile) {
                    Text("审查").tag("review")
                    Text("编辑").tag("edit")
                }
                .fixedSize()
                Picker("工具", selection: $tool) {
                    ForEach(availableTools, id: \.self) { value in
                        Text(toolLabel(value)).tag(value)
                    }
                }
                .fixedSize()
            }
            HStack(spacing: 12) {
                Picker("路径匹配", selection: $selector) {
                    Text("精确").tag("exact")
                    Text("通配").tag("glob")
                }
                .fixedSize()
                Picker("效果", selection: $effect) {
                    Text("允许").tag("allow")
                    Text("询问").tag("ask")
                    Text("拒绝").tag("deny")
                }
                .fixedSize()
                Spacer()
            }
            TextField(
                selector == "glob" ? "路径模式，例如 Sources/**/*.swift" : "路径，例如 README.md",
                text: $path
            )
            .textFieldStyle(.roundedBorder)
            Text(ruleHint)
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                Button("添加规则") { addRule() }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canAddRule || action.active)
                if action.active {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("正在保存")
                }
                Spacer()
            }
        }
    }

    private var commonSection: some View {
        ManagementSection(title: "常用规则") {
            HStack {
                Text("自动允许 CodeBuddy 在工作副本内读取和搜索。")
                    .font(.callout).foregroundStyle(.secondary)
                Spacer()
                Button("启用常用规则") { enableCommonRules() }
                    .buttonStyle(.borderedProminent)
                    .disabled(action.active || !hasLoaded || loading)
            }
        }
    }

    private var recentSection: some View {
        DisclosureGroup("最近规则命中") {
            if recent.isEmpty {
                Text("还没有规则命中记录。")
                    .font(.callout).foregroundStyle(.secondary)
            }
            ForEach(recent) { entry in
                HStack(alignment: .top, spacing: 10) {
                    effectBadge(entry.ruleMatch.rule.effect)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(entry.ruleMatch.target).textSelection(.enabled)
                        let workspace = workspaces.first { $0.workspaceId == entry.workspaceId }?.name ?? "工作区"
                        Text("\(workspace) · \(scopeLabel(entry.ruleMatch.rule)) · \(toolLabel(entry.ruleMatch.rule.tool)) · \(entry.ruleMatch.rule.path)")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text(entry.decidedAt ?? "").font(.caption).foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }
        }
    }

    private var ruleHint: String {
        if profile == "review" {
            return "搜索规则匹配搜索目录。“.” 代表工作副本根目录。"
        }
        return "编辑规则在工作区启用相应后端的原生文件预览时生效。"
    }

    private func load() async {
        let key = loadKey
        let scopeID = workspaceSelection

        if loadedScope != scopeID {
            rules = []
            commandRules = []
            recent = []
            hasLoaded = false
            loadedScope = scopeID
        }
        loading = true
        loadError = nil

        do {
            let text = try await client.command(rulesCommand(scopeID), useData: false)
            guard !Task.isCancelled, key == loadKey else { return }
            let response = try JSONDecoder().decode(RulesResponse.self, from: Data(text.utf8))
            rules = response.rules
            commandRules = response.commandRules
            workspaces = response.workspaces
            isolationEnabled = response.isolationEnabled
            reviewApprovalEnabled = response.reviewApprovalEnabled
            recent = response.recent
            hasLoaded = true
            applyPolicyDefaults(scopeID: scopeID, workspaces: response.workspaces)
            if !scopeID.isEmpty,
               !response.workspaces.contains(where: { $0.workspaceId == scopeID }) {
                workspaceSelection = ""
            }
        } catch {
            guard !Task.isCancelled, key == loadKey else { return }
            if error is DecodingError {
                loadError = "无法读取规则数据，请刷新或升级后重试。"
            } else {
                loadError = error.localizedDescription
            }
        }

        if key == loadKey {
            loading = false
        }
    }

    private func applyPolicyDefaults(scopeID: String, workspaces: [RuleWorkspace]) {
        guard policyScope != scopeID else { return }
        policyScope = scopeID
        guard let workspace = workspaces.first(where: { $0.workspaceId == scopeID }) else {
            if scopeID.isEmpty {
                inheritGlobal = true
                legacyMiss = "ask"
            }
            return
        }
        inheritGlobal = workspace.inheritGlobal
        legacyMiss = normalizedLegacyMiss(workspace.legacyMiss)
    }

    private func normalizedLegacyMiss(_ value: String) -> String {
        ["deny", "ask"].contains(value) ? value : "ask"
    }

    private func rulesCommand(_ workspaceID: String) -> [String] {
        var arguments = ["operator", "rules", "--json"]
        if !workspaceID.isEmpty {
            arguments.append("--workspace-id=\(workspaceID)")
        }
        return arguments + dataFlag
    }

    private func ruleSetArguments(
        backend: String,
        profile: String,
        tool: String,
        selector: String,
        path: String,
        effect: String,
        workspaceID: String?,
        generation: Int?
    ) -> [String] {
        var arguments = [
            "operator", "rule-set",
            "--backend=\(backend)",
            "--profile=\(profile)",
            "--tool=\(tool)",
            "--selector=\(selector)",
            "--path=\(path)",
            "--effect=\(effect)"
        ]
        if let workspaceID, !workspaceID.isEmpty {
            arguments.append("--workspace-id=\(workspaceID)")
            if let generation {
                arguments.append("--generation=\(generation)")
            }
        }
        return arguments + dataFlag
    }

    private func addRule() {
        guard canAddRule, !action.active else { return }
        let workspaceID = workspaceSelection.isEmpty ? nil : workspaceSelection
        let generation = workspaceSelection.isEmpty ? nil : selectedWorkspace?.generation
        let arguments = ruleSetArguments(
            backend: backendID,
            profile: profile,
            tool: tool,
            selector: selector,
            path: path,
            effect: effect,
            workspaceID: workspaceID,
            generation: generation
        )
        action.send({
            try await client.command(arguments, useData: false)
        }, success: { _ in
            path = ""
            refreshAfterMutation()
        }, notice: "已添加规则。")
    }

    private func changeEffect(_ rule: ApprovalRule, to newEffect: String) {
        guard newEffect != rule.effect, !action.active else { return }
        let arguments = ruleSetArguments(
            backend: rule.backendId,
            profile: rule.profile,
            tool: rule.tool,
            selector: rule.selector,
            path: rule.path,
            effect: newEffect,
            workspaceID: rule.workspaceId,
            generation: generation(for: rule)
        )
        action.send({
            try await client.command(arguments, useData: false)
        }, success: { _ in
            refreshAfterMutation()
        }, notice: "已改为\(effectLabel(newEffect))。")
    }

    private func removeRule(_ ruleId: String) {
        guard !action.active else { return }
        let arguments = ["operator", "rule-remove", "--rule-id=\(ruleId)"] + dataFlag
        action.send({
            try await client.command(arguments, useData: false)
        }, success: { _ in
            refreshAfterMutation()
        }, notice: "已撤销规则。")
    }

    private func savePolicy() {
        guard let workspace = selectedWorkspace, !action.active else { return }
        let arguments = [
            "operator", "policy-set",
            "--workspace-id=\(workspace.workspaceId)",
            "--generation=\(workspace.generation)",
            "--inherit-global=\(inheritGlobal ? "true" : "false")",
            "--legacy-miss=\(legacyMiss)"
        ] + dataFlag
        action.send({
            try await client.command(arguments, useData: false)
        }, success: { _ in
            refreshAfterMutation()
        }, notice: "已保存工作区策略。")
    }

    private func enableCommonRules() {
        guard workspaceSelection.isEmpty, !action.active else { return }
        let arguments = ["operator", "common-rules"] + dataFlag
        action.send({
            try await client.command(arguments, useData: false)
        }, success: { _ in
            refreshAfterMutation()
        }, notice: "已启用常用规则。")
    }

    private func setReviewApprovals(_ enabled: Bool) {
        var arguments = ["operator", "review-approvals", "--enabled=\(enabled)"]
        if !workspaceSelection.isEmpty {
            guard let workspace = selectedWorkspace else { return }
            arguments += ["--workspace-id=\(workspace.workspaceId)", "--generation=\(workspace.generation)"]
        }
        let command = arguments + dataFlag
        action.send({
            try await client.command(command, useData: false)
        }, success: { _ in
            reviewApprovalEnabled = enabled
            refreshAfterMutation()
        })
    }

    private func refreshAfterMutation() {
        Task { @MainActor in await load() }
    }

    private func generation(for rule: ApprovalRule) -> Int? {
        if let generation = rule.workspaceGeneration {
            return generation
        }
        guard let workspaceID = rule.workspaceId else { return nil }
        return workspaces.first { $0.workspaceId == workspaceID }?.generation
    }

    private func normalizeSelection() {
        if profile == "review" {
            backendID = "codebuddy"
        }
        if !availableTools.contains(tool) {
            tool = availableTools.first ?? "read"
        }
    }

    private func scopeLabel(_ rule: ApprovalRule) -> String {
        guard let workspaceID = rule.workspaceId, !workspaceID.isEmpty else {
            return "全局"
        }
        if let workspace = workspaces.first(where: { $0.workspaceId == workspaceID }) {
            return workspace.name.isEmpty ? "工作区" : workspace.name
        }
        return "工作区"
    }

    private func backendLabel(_ id: String) -> String {
        switch id {
        case "opencode": "OpenCode"
        case "codebuddy": "CodeBuddy"
        case "qoder": "Qoder"
        default: id
        }
    }

    private func profileLabel(_ id: String) -> String {
        switch id {
        case "review": "审查"
        case "edit": "编辑"
        default: id
        }
    }

    private func toolLabel(_ id: String) -> String {
        switch id {
        case "read": "读取"
        case "glob": "查找文件"
        case "grep": "搜索"
        case "write": "写入"
        case "edit": "编辑"
        case "delete": "删除"
        default: id
        }
    }

    private func selectorLabel(_ id: String) -> String {
        switch id {
        case "exact": "精确"
        case "glob": "通配"
        default: id
        }
    }

    private func effectLabel(_ id: String) -> String {
        switch id {
        case "allow": "允许"
        case "ask": "询问"
        case "deny": "拒绝"
        default: id
        }
    }

    private func effectColor(_ effect: String) -> Color {
        switch effect {
        case "allow":
            return .green
        case "deny":
            return .red
        default:
            return .orange
        }
    }
}

private struct ApprovalRule: Decodable, Identifiable {
    let ruleId: String
    let workspaceId: String?
    let workspaceGeneration: Int?
    let backendId: String
    let profile: String
    let tool: String
    let selector: String
    let path: String
    let effect: String
    let createdAt: String

    var id: String { ruleId }
}

private struct RuleWorkspace: Decodable, Identifiable {
    let workspaceId: String
    let name: String
    let generation: Int
    let profiles: [String]
    let inheritGlobal: Bool
    let legacyMiss: String

    var id: String { workspaceId }
}

private struct RulesResponse: Decodable {
    let rules: [ApprovalRule]
    let commandRules: [CommandApprovalRule]
    let workspaces: [RuleWorkspace]
    let isolationEnabled: Bool?
    let reviewApprovalEnabled: Bool
    let recent: [RuleActivity]
}

private struct CommandApprovalRule: Decodable, Identifiable {
    let ruleId: String
    let commandId: String
    let backendId: String
    let profile: String
    var id: String { ruleId }
}

private struct RuleRemoval {
    let id: String
    let label: String
}

private struct RuleActivity: Decodable, Identifiable {
    struct Match: Decodable {
        let target: String
        let rule: ApprovalRule
    }
    let approvalId: String
    let workspaceId: String
    let decidedAt: String?
    let ruleMatch: Match

    var id: String { approvalId }
}

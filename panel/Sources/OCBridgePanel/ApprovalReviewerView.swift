import SwiftUI

@MainActor
struct ApprovalReviewerView: View {
    let client: BridgeClient
    let dataFlag: [String]
    let refreshKey: [String]
    let onSave: () -> Void

    @State private var saved: ReviewerSettings?
    @State private var enabled = false
    @State private var model = ""
    @State private var busy = false
    @State private var error: String?
    @State private var notice: String?

    var body: some View {
        ManagementSection(title: "独立模型审批") {
            if let saved {
                LabeledContent("已保存模式", value: saved.enabled ? "独立模型审批" : "规则与人工审批")
                if let model = saved.model {
                    LabeledContent(saved.enabled ? "已保存模型" : "上次选择的模型", value: model)
                }
                if saved.runtimeKnown {
                    LabeledContent("后台正在使用", value: saved.runningModel ?? "规则与人工审批")
                }
                if let text = runtimeMessage(saved) {
                    Text(text).font(.caption).foregroundStyle(.secondary)
                }

                Divider()
                Picker("审批模式", selection: $enabled) {
                    Text("规则与人工审批").tag(false)
                    Text("独立模型审批").tag(true)
                }
                .pickerStyle(.menu)
                .disabled(busy)
                if enabled {
                    Picker("审批模型", selection: $model) {
                        Text("选择 CodeBuddy 模型").tag("")
                        if !model.isEmpty && !saved.availableModels.contains(model) {
                            Text("\(model)（当前目录未列出）").tag(model)
                        }
                        ForEach(saved.availableModels, id: \.self) { id in
                            Text(id == saved.recommendedModel ? "\(id)（推荐）" : id).tag(id)
                        }
                    }
                    .pickerStyle(.menu)
                    .disabled(busy || saved.availableModels.isEmpty)
                }
                if enabled && !saved.canEnable {
                    Text("启用审批模型需要 v3 配置、使用本机登录的 CodeBuddy 和系统隔离。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let catalogError = saved.catalogError {
                    Text(catalogError).font(.caption).foregroundStyle(.secondary)
                } else if saved.availableModels.isEmpty {
                    Text(saved.catalogDiscoveredAt == nil ? "刷新可用模型以读取 CodeBuddy 账户目录。" : "CodeBuddy 账户目录没有可选模型。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if saved.workspaceCount == 0 {
                    Text("当前配置没有启用独立模型审批的工作区。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    Button("保存审批设置") {
                        let action = enabled ? ["set", model] : ["off"]
                        Task { await request(action, saving: true) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canSave(saved))
                    Button("刷新可用模型", systemImage: "arrow.clockwise") {
                        Task { await request(["show", "--online"], preserveDraft: true) }
                    }
                    .disabled(busy || !saved.canRefresh)
                }
            }
            if busy { ProgressView().controlSize(.small).accessibilityLabel("正在读取审批设置") }
            if let error {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(.callout).foregroundStyle(.red).textSelection(.enabled)
            }
            if let notice {
                Label(notice, systemImage: "checkmark.circle").font(.callout).foregroundStyle(.secondary)
            }
        }
        .task(id: refreshKey) { await request(["show"]) }
    }

    private func canSave(_ settings: ReviewerSettings) -> Bool {
        guard !busy else { return false }
        if !enabled { return settings.enabled }
        return settings.canEnable && settings.availableModels.contains(model) && (!settings.enabled || model != settings.model)
    }

    private func runtimeMessage(_ settings: ReviewerSettings) -> String? {
        if settings.otherConfig { return "当前后台加载了另一个配置。此设置会在使用当前配置启动后台时加载。" }
        switch settings.serviceState {
        case "stopped": return "后台未启动。已保存设置会在下次启动时加载。"
        case "running":
            if settings.restartRequired { return "设置会在后台下次启动时生效。正在运行的后台继续使用已加载的设置。" }
            if !settings.runtimeKnown { return "当前后台版本未报告审批模型状态。" }
            if settings.enabled && settings.runningModel == nil { return "后台未启用审批模型，请检查隔离状态。" }
            return nil
        default: return "无法读取后台状态。已保存设置会在下次启动时加载。"
        }
    }

    private func request(_ arguments: [String], saving: Bool = false, preserveDraft: Bool = false) async {
        guard !busy else { return }
        busy = true
        error = nil
        notice = nil
        defer { busy = false }
        do {
            let output = try await client.command(["config", "approval-reviewer"] + arguments + dataFlag + ["--json"], useConfig: true)
            let settings = try JSONDecoder().decode(ReviewerSettings.self, from: Data(output.utf8))
            if !preserveDraft {
                enabled = settings.enabled
                model = settings.model ?? settings.recommendedModel ?? ""
            } else if model.isEmpty {
                model = settings.recommendedModel ?? ""
            }
            saved = settings
            if saving && settings.changed {
                notice = "审批设置已保存。"
                onSave()
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct ReviewerSettings: Decodable {
    let enabled: Bool
    let model: String?
    let runningModel: String?
    let runtimeKnown: Bool
    let serviceState: String
    let otherConfig: Bool
    let restartRequired: Bool
    let canRefresh: Bool
    let canEnable: Bool
    let workspaceCount: Int
    let availableModels: [String]
    let recommendedModel: String?
    let catalogDiscoveredAt: String?
    let catalogError: String?
    let changed: Bool
}

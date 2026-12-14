import SwiftUI

@MainActor
struct ApprovalManagementView: View {
    let client: BridgeClient
    let status: BridgeStatus?
    let waitingForService: Bool
    let refreshStatus: () -> Void

    @StateObject private var lookup = ManagementRequest()
    @StateObject private var decision = ManagementRequest()
    @StateObject private var cancellation = ManagementRequest()
    @State private var page = Page.queue
    @State private var rulesRefresh = 0
    @State private var reviewerRefresh = 0
    @State private var target = [String]()
    @State private var approvals: [PermissionApproval]?
    @State private var operations: OperationPage?
    @State private var inspection: Inspection?
    @State private var confirmation: OperatorDecision?
    @State private var executingCommand: String?
    @State private var result = ""
    @State private var runFilter = ""
    @State private var stateFilter = ""
    @State private var limit = "100"
    @State private var operationID = ""
    @State private var releaseSessionID = ""
    @State private var releaseNote = ""

    private var dataFlag: [String] { targetDataFlag(status, client) }
    private var reviewerScope: [String] { [client.configPath ?? status?.configFile ?? ""] + dataFlag }
    private var context: [String] {
        dataFlag + [status?.state ?? "", String(status?.serviceEpoch ?? 0)]
    }
    private var ready: Bool { !dataFlag.isEmpty && status?.state == "running" }
    private var busy: Bool { lookup.active || decision.active || cancellation.active }
    private var canFilter: Bool {
        guard let value = Int(limit.managementTrimmed), (1...200).contains(value) else { return false }
        let runID = runFilter.managementTrimmed
        return runID.isEmpty || Self.validID(runID, prefix: "run_")
    }

    var body: some View {
        VStack(spacing: 0) {
            ManagementPageHeader(title: "审批") {
                Picker("审批视图", selection: $page) {
                    Text("待处理").tag(Page.queue)
                    Text("自动审批规则").tag(Page.rules)
                    Text("审批模型").tag(Page.reviewer)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
                Button("刷新", systemImage: "arrow.clockwise") {
                    switch page {
                    case .queue: reload()
                    case .rules: rulesRefresh += 1
                    case .reviewer: reviewerRefresh += 1
                    }
                }
                    .buttonStyle(.bordered)
                    .disabled(page != .reviewer && (!ready || busy))
            }
            Divider()
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ManagementRequestFeedback(request: lookup)
                        ManagementRequestFeedback(request: decision)
                        ManagementRequestFeedback(request: cancellation)
                        if page == .reviewer {
                            ApprovalReviewerView(client: client, dataFlag: dataFlag,
                                                 refreshKey: context + [String(reviewerRefresh)], onSave: refreshStatus)
                                .id(reviewerScope)
                        } else if !ready {
                            if !waitingForService {
                                Label(status?.state == "stopped" ? "启动服务后可查询审批和操作。" : "服务状态暂不可用。",
                                      systemImage: "circle.dotted")
                                    .foregroundStyle(.secondary)
                            }
                        } else if page == .rules {
                            ApprovalRulesView(client: client, dataFlag: dataFlag, refreshToken: rulesRefresh)
                                .id(context)
                        } else {
                            if let inspection {
                                detail(inspection).id("operator-detail")
                            }
                            if !result.isEmpty {
                                ManagementSection(title: "执行结果") { ManagementText(text: result) }
                            }
                            approvalQueue
                            operationQueue
                            releaseControls
                        }
                    }
                    .padding(22)
                }
                .onChange(of: inspection?.id) { _, id in
                    if id != nil { reader.scrollTo("operator-detail", anchor: .top) }
                }
            }
        }
        .task(id: context) {
            target = context
            approvals = nil
            operations = nil
            inspection = nil
            confirmation = nil
            executingCommand = nil
            result = ""
            if ready { reload() }
        }
        .alert(
            "确认操作",
            isPresented: Binding(
                get: { confirmation != nil },
                set: { if !$0 { confirmation = nil } }
            ),
            presenting: confirmation
        ) { pending in
            Button("返回", role: .cancel) {}
            Button(pending.title, role: pending.destructive ? .destructive : nil) { submit(pending) }
        } message: { pending in
            Text(pending.subject.joined(separator: "\n"))
        }
    }

    private enum Page: Hashable { case queue, rules, reviewer }

    private var approvalQueue: some View {
        ManagementSection(title: "待处理审批") {
            if let approvals {
                if approvals.isEmpty {
                    Text("当前没有待处理的审批。").foregroundStyle(.secondary)
                }
                ForEach(approvals) { approval in
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(approval.toolName).font(.callout.weight(.semibold))
                            Text(approval.targetPaths.first ?? approval.runId)
                                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Spacer()
                        Button("查看请求") { inspection = .approval(approval) }
                            .disabled(busy || !ready)
                    }
                }
            } else if lookup.error == nil {
                Text("正在读取待处理审批…").font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    private var operationQueue: some View {
        ManagementSection(title: "受控操作") {
            HStack {
                TextField("任务 ID（可选）", text: $runFilter)
                    .textFieldStyle(.roundedBorder)
                Picker("状态", selection: $stateFilter) {
                    Text("全部").tag("")
                    ForEach(Self.operationStates, id: \.self) { state in
                        Text(Self.stateLabel(state)).tag(state)
                    }
                }
                .fixedSize()
                TextField("条数", text: $limit)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 48)
                    .help("最多显示 1 至 200 条")
                Button("查询") { reload(operationsOnly: true) }
                    .disabled(!ready || busy || !canFilter)
            }
            HStack {
                TextField("操作 ID", text: $operationID).textFieldStyle(.roundedBorder)
                Button("按 ID 查看") { inspect(operationID.managementTrimmed) }
                    .disabled(!ready || busy || !Self.validID(operationID.managementTrimmed, prefix: "opr_"))
            }
            if let operations {
                if operations.operations.isEmpty {
                    Text("当前没有匹配的操作。").foregroundStyle(.secondary)
                } else {
                    if operations.total > operations.operations.count {
                        Text("显示 \(operations.operations.count) 条，共 \(operations.total) 条")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(operations.operations) { operation in
                        operationRow(operation)
                    }
                }
            }
        }
    }

    private func operationRow(_ operation: ControlledOperation) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 4) {
                Text(operation.kindLabel).font(.callout.weight(.semibold))
                Text(operation.targets.first?.path ?? operation.operationId)
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            Text(Self.stateLabel(operation.state)).font(.caption).foregroundStyle(.secondary)
            Button("查看操作") { inspect(operation.operationId) }.disabled(!ready || busy)
        }
    }

    private var releaseControls: some View {
        ManagementSection(title: "解除会话阻塞") {
            TextField("会话 ID", text: $releaseSessionID).textFieldStyle(.roundedBorder)
            TextField("本地核对备注（可选）", text: $releaseNote).textFieldStyle(.roundedBorder)
            Button("解除阻塞") { prepareRelease() }
                .disabled(!ready || busy || !Self.validID(releaseSessionID.managementTrimmed, prefix: "ses_") ||
                          releaseNote.managementTrimmed.utf16.count > 256)
        }
    }

    private func detail(_ inspection: Inspection) -> some View {
        ManagementSection(title: inspection.title) {
            HStack {
                Text(inspection.id).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                Spacer()
                Button("关闭详情", systemImage: "xmark") { self.inspection = nil }
                    .labelStyle(.iconOnly)
                    .disabled(executingCommand != nil)
            }
            switch inspection {
            case let .approval(approval):
                approvalDetail(approval)
            case let .operation(operation):
                operationDetail(operation)
            }
        }
    }

    private func approvalDetail(_ approval: PermissionApproval) -> some View {
        Group {
            metadata(
                session: approval.sessionId,
                run: approval.runId,
                workspace: approval.remember?.workspaceName ?? approval.workspaceId,
                targets: approval.targetPaths,
                hash: approval.payloadHash,
                expires: approval.expiresAt
            )
            LabeledContent("执行与代际", value: "\(approval.attemptId) · \(approval.serverEpoch)")
                .font(.caption).textSelection(.enabled)
            LabeledContent("调用 ID", value: approval.toolCallId).font(.caption).textSelection(.enabled)
            ManagementText(text: approval.argumentsText.isEmpty ? "（空参数）" : approval.argumentsText)
            if approval.truncated {
                Label("参数超出显示上限，只能在此拒绝请求。", systemImage: "exclamationmark.triangle")
                    .font(.callout).foregroundStyle(.orange)
            }
            if !approval.waitlisted {
                Text("请求正在收尾或等待进入审批。").font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                Button("仅本次允许") { preparePermission(approval, choice: .allowOnce) }
                    .buttonStyle(.borderedProminent)
                    .disabled(!approval.canDecide || approval.truncated)
                if approval.remember != nil {
                    Button("此工作区始终允许…") { preparePermission(approval, choice: .allowAlways) }
                        .disabled(!approval.canDecide || approval.truncated)
                }
                Button("拒绝", role: .destructive) { preparePermission(approval, choice: .deny) }
                    .disabled(!approval.canDecide)
                Spacer()
                Button("填入会话 ID") { releaseSessionID = approval.sessionId }
            }
            .disabled(!ready || busy)
        }
    }

    private func operationDetail(_ operation: ControlledOperation) -> some View {
        Group {
            metadata(
                session: operation.sessionId,
                run: operation.runId,
                workspace: operation.workspaceId,
                targets: operation.targets.map(\.path),
                hash: operation.payloadHash,
                expires: operation.expiresAt
            )
            LabeledContent("状态与版本", value: "\(Self.stateLabel(operation.state)) · \(operation.revision)")
                .font(.caption)
            if let resultText = operation.resultText, !resultText.isEmpty {
                Text(resultText).font(.callout).textSelection(.enabled)
            }
            if let ruleId = operation.approvalRuleId {
                LabeledContent("命中规则", value: ruleId).font(.caption).textSelection(.enabled)
            }
            if let content = operation.contentText {
                ManagementText(text: content)
            }
            if !operation.complete {
                Label("未取得完整操作内容，请重新查询。", systemImage: "exclamationmark.triangle")
                    .font(.callout).foregroundStyle(.orange)
            }
            operationActions(operation)
            Button("填入会话 ID") { releaseSessionID = operation.sessionId }
        }
    }

    private func operationActions(_ operation: ControlledOperation) -> some View {
        HStack {
            HStack {
                switch operation.state {
                case "proposed":
                    Button("仅批准") { prepareOperation(operation, action: .approve) }
                        .disabled(!operation.complete)
                    Button(operation.isCommand ? "批准并执行" : "批准并应用") {
                        prepareOperation(operation, action: .approveApply)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!operation.complete)
                    if operation.rememberCommand != nil {
                        Button("此工作区始终允许…") { prepareOperation(operation, action: .rememberCommand) }
                            .disabled(!operation.complete)
                    }
                    Button("拒绝", role: .destructive) { prepareOperation(operation, action: .deny) }
                case "approved":
                    Button(operation.isCommand ? "执行" : "应用") { prepareOperation(operation, action: .apply) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!operation.complete)
                case "unknown":
                    Button("核对结果") { prepareOperation(operation, action: .verify) }
                default:
                    EmptyView()
                }
            }
            .disabled(!ready || busy)
            if operation.canCancel || executingCommand == operation.operationId {
                Button("取消操作", role: .destructive) { prepareOperation(operation, action: .cancel) }
                    .disabled(!ready || lookup.active || cancellation.active ||
                              (decision.active && executingCommand != operation.operationId))
            }
        }
    }

    private func metadata(
        session: String, run: String, workspace: String, targets: [String], hash: String, expires: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            if !targets.isEmpty { LabeledContent("目标路径", value: targets.joined(separator: "\n")) }
            LabeledContent("工作区", value: workspace)
            LabeledContent("任务", value: run)
            LabeledContent("会话", value: session)
            LabeledContent("请求摘要", value: hash)
            LabeledContent("有效期至", value: expires)
        }
        .font(.caption)
        .textSelection(.enabled)
    }

    private func reload(operationsOnly: Bool = false) {
        guard ready, !lookup.active, !operationsOnly || canFilter else { return }
        let scope = context
        let approvalQuery = operatorCommand(["approvals", "--json"])
        var filters = ["operations", "--json", "--limit=\(limit.managementTrimmed)"]
        if !runFilter.managementTrimmed.isEmpty { filters.append("--run-id=\(runFilter.managementTrimmed)") }
        if !stateFilter.isEmpty { filters.append("--state=\(stateFilter)") }
        let operationQuery = canFilter ? operatorCommand(filters) : nil
        lookup.send({
            if !operationsOnly {
                let page = try await fetch(ApprovalPage.self, approvalQuery)
                if target == scope {
                    approvals = page.approvals
                    if case let .approval(previous) = inspection {
                        inspection = page.approvals.first { $0.id == previous.id }.map(Inspection.approval)
                    }
                }
            }
            if let operationQuery {
                let page = try await fetch(OperationPage.self, operationQuery)
                if target == scope {
                    operations = page
                    if case let .operation(previous) = inspection,
                       let current = page.operations.first(where: { $0.id == previous.id }),
                       current.revision != previous.revision {
                        inspection = nil
                    }
                }
            }
            return ""
        })
    }

    private func inspect(_ operationID: String) {
        let scope = context
        let query = operatorCommand(["operation", "--operation-id=\(operationID)", "--json"])
        lookup.send({
            let detail = try await fetch(OperationDetails.self, query).operation
            guard detail.operationId == operationID else { throw OperatorViewError.invalidDetails }
            if target == scope { inspection = .operation(detail) }
            return ""
        })
    }

    private func preparePermission(_ approval: PermissionApproval, choice: PermissionChoice) {
        guard approval.canDecide, choice == .deny || !approval.truncated else { return }
        var subject = [approval.toolName, approval.approvalId] + approval.targetPaths
        if choice == .allowAlways {
            guard let preview = approval.remember else { return }
            subject = [
                preview.workspaceName,
                "\(preview.rule.backendId) · \(preview.rule.profile) · \(preview.rule.tool)",
                preview.rule.path,
                "以后对此路径的同类请求将自动允许。可在自动审批规则中撤销。"
            ]
        }
        confirmation = OperatorDecision(
            title: choice.title,
            subject: subject,
            arguments: operatorCommand([
                "decide", "--approval-id=\(approval.approvalId)", "--decision=\(choice.rawValue)",
                "--payload-hash=\(approval.payloadHash)", "--server-epoch=\(approval.serverEpoch)",
                "--attempt-id=\(approval.attemptId)"
            ]),
            destructive: choice == .deny
        )
    }

    private func prepareOperation(_ operation: ControlledOperation, action: OperationAction) {
        let submitArguments = [action.command, "--operation-id=\(operation.operationId)"]
        var flags = [String]()
        switch action {
        case .approve, .approveApply, .rememberCommand:
            flags += ["--payload-hash=\(operation.payloadHash)", "--expected-revision=\(operation.revision)"]
            if action == .approve { flags.append("--no-apply") }
            if action == .rememberCommand { flags.append("--remember") }
        case .deny:
            flags.append("--expected-revision=\(operation.revision)")
        default:
            break
        }
        let subject = action == .rememberCommand ? [
            operation.rememberCommand ?? operation.operationId,
            "执行本次命令。以后在同一工作区发起任务时选中这个命令，相同定义可自动执行。"
        ] : [operation.kindLabel, operation.operationId] + operation.targets.map(\.path)
        let pending = OperatorDecision(
            title: action.title(isCommand: operation.isCommand),
            subject: subject,
            arguments: operatorCommand(submitArguments + flags),
            destructive: action == .deny || action == .cancel,
            startsCommand: operation.isCommand && (action == .apply || action == .approveApply || action == .rememberCommand)
                ? operation.operationId : nil,
            cancelsOperation: action == .cancel
        )
        if action == .verify { submit(pending) } else { confirmation = pending }
    }

    private func prepareRelease() {
        let sessionID = releaseSessionID.managementTrimmed
        let note = releaseNote.managementTrimmed
        let details = note.isEmpty ? [sessionID] : [sessionID, note]
        let flags = note.isEmpty ? [] : ["--note=\(note)"]
        confirmation = OperatorDecision(
            title: "解除阻塞",
            subject: details + ["这会清除本地阻塞标记。恢复核验状态由后端单独记录。"],
            arguments: operatorCommand(["release", "--session-id=\(sessionID)"] + flags),
            destructive: false
        )
    }

    private func submit(_ pending: OperatorDecision) {
        guard ready, !lookup.active else { return }
        let scope = context
        let request = pending.cancelsOperation ? cancellation : decision
        guard !request.active else { return }
        if !pending.cancelsOperation { executingCommand = pending.startsCommand }
        request.send({
            defer { if !pending.cancelsOperation && target == scope { executingCommand = nil } }
            return try await client.command(pending.arguments, useData: false)
        }, success: { output in
            guard target == scope else { return }
            result = output
            inspection = nil
            rulesRefresh += 1
            reload()
        })
    }

    private func operatorCommand(_ arguments: [String]) -> [String] {
        ["operator"] + arguments + dataFlag
    }

    private func fetch<T: Decodable>(_ type: T.Type, _ command: [String]) async throws -> T {
        let text = try await client.command(command, useData: false)
        do {
            return try JSONDecoder().decode(type, from: Data(text.utf8))
        } catch {
            throw OperatorViewError.invalidDetails
        }
    }

    private static func validID(_ value: String, prefix: String) -> Bool {
        value.hasPrefix(prefix) && value == value.lowercased() && UUID(uuidString: String(value.dropFirst(prefix.count))) != nil
    }

    private static let operationStates = [
        "proposed", "approved", "applied", "denied", "expired", "cancelled", "failed", "unknown"
    ]

    private static func stateLabel(_ state: String) -> String {
        switch state {
        case "proposed": "待批准"
        case "approved": "已批准"
        case "applied": "已完成"
        case "denied": "已拒绝"
        case "expired": "已过期"
        case "cancelled": "已取消"
        case "failed": "失败"
        case "unknown": "待核对"
        default: state
        }
    }
}

private struct PermissionApproval: Decodable, Identifiable {
    let approvalId: String
    let runId: String
    let sessionId: String
    let workspaceId: String
    let attemptId: String
    let serverEpoch: Int
    let toolName: String
    let toolCallId: String
    let argumentsText: String
    let targetPaths: [String]
    let payloadHash: String
    let expiresAt: String
    let state: String
    let waitlisted: Bool
    let remember: RememberedPermission?

    var id: String { approvalId }
    var truncated: Bool { argumentsText.hasSuffix("…[truncated]") }
    var canDecide: Bool { state == "pending" && waitlisted }
}

private enum PermissionChoice: String {
    case allowOnce = "allow_once"
    case allowAlways = "allow_always"
    case deny

    var title: String {
        switch self {
        case .allowOnce: "仅本次允许"
        case .allowAlways: "此工作区始终允许"
        case .deny: "拒绝请求"
        }
    }
}

private struct RememberedPermission: Decodable {
    struct Rule: Decodable {
        let backendId: String
        let profile: String
        let tool: String
        let path: String
    }

    let rule: Rule
    let workspaceName: String
}

private struct ApprovalPage: Decodable {
    let approvals: [PermissionApproval]
}

private struct ControlledOperation: Decodable, Identifiable {
    struct Target: Decodable { let path: String }

    let operationId: String
    let runId: String
    let sessionId: String
    let workspaceId: String
    let kind: String
    let state: String
    let targets: [Target]
    let payloadHash: String
    let expiresAt: String
    let resultText: String?
    let revision: Int
    let contentBytes: Int
    let contentText: String?
    let approvalRuleId: String?
    let rememberCommand: String?

    var id: String { operationId }
    var isCommand: Bool { kind == "shell_exec" }
    var kindLabel: String {
        switch kind {
        case "patch_apply": "补丁"
        case "shell_exec": "受控命令"
        default: kind
        }
    }
    var complete: Bool { contentText?.utf8.count == contentBytes }
    var canCancel: Bool {
        state == "proposed" || state == "approved" ||
            (isCommand && state == "unknown" && resultText?.hasPrefix("command_executing:") == true)
    }
}

private struct OperationPage: Decodable {
    let operations: [ControlledOperation]
    let total: Int
}

private struct OperationDetails: Decodable {
    let operation: ControlledOperation
}

private enum Inspection: Identifiable {
    case approval(PermissionApproval)
    case operation(ControlledOperation)

    var id: String {
        switch self {
        case let .approval(item): item.id
        case let .operation(item): item.id
        }
    }
    var title: String {
        switch self {
        case let .approval(item): "\(item.toolName) 审批"
        case let .operation(item): "\(item.kindLabel)详情"
        }
    }
}

private enum OperationAction: String {
    case approve, approveApply, rememberCommand, deny, apply, verify, cancel

    var command: String { self == .approveApply || self == .rememberCommand ? "approve" : rawValue }

    func title(isCommand: Bool) -> String {
        switch self {
        case .approve: "仅批准"
        case .approveApply: isCommand ? "批准并执行" : "批准并应用"
        case .rememberCommand: "保存规则并执行"
        case .deny: "拒绝操作"
        case .apply: isCommand ? "执行命令" : "应用补丁"
        case .verify: "核对结果"
        case .cancel: "取消操作"
        }
    }
}

private struct OperatorDecision {
    let title: String
    let subject: [String]
    let arguments: [String]
    let destructive: Bool
    var startsCommand: String? = nil
    var cancelsOperation = false
}

private enum OperatorViewError: LocalizedError {
    case invalidDetails

    var errorDescription: String? { "无法读取审批或操作记录，请刷新后重试。" }
}

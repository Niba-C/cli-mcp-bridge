import CryptoKit
import SwiftUI

struct RunManagementView: View {
    let client: BridgeClient
    let status: BridgeStatus?
    let waitingForService: Bool
    var onChanged: () -> Void = {}

    @StateObject private var request = ManagementRequest()
    @State private var showingStart = false
    @State private var workspaces: [String] = []
    @State private var workspace = ""
    @State private var session = ""
    @State private var backend = ""
    @State private var model = ""
    @State private var profile = ""
    @State private var prompt = ""
    @State private var waitTime = ""
    @State private var autoPatch = false
    @State private var commandID = ""
    @State private var requestID = ""

    @State private var lookup = ""
    @State private var useRequestID = false
    @State private var currentRunID: String?
    @State private var resolvedRequestID: String?
    @State private var details = ""
    @State private var afterSequence = ""
    @State private var eventLimit = ""
    @State private var nextEventSequence: Int?
    @State private var artifacts: [RunArtifact] = []
    @State private var artifact: RunArtifact?
    @State private var artifactText = ""
    @State private var nextOffset: Int?
    @State private var patchVerified = false
    @State private var source = ""
    @State private var checkedSource: String?
    @State private var confirmApply = false
    @State private var stopAction: String?
    @State private var artifactLookup = ""
    @State private var artifactOffset = ""
    @State private var artifactLimit = ""
    @State private var directArtifactPage: ArtifactPage?

    private struct RunArtifact: Decodable, Identifiable {
        let artifactId: String
        let sha256: String
        let label: String?
        let truncated: Bool?
        var id: String { artifactId }
        var isPatch: Bool { (label == "workspace-patch" || label == "patch-applied") && truncated != true }
    }

    private struct ArtifactPage: Decodable {
        struct Content: Decodable {
            let text: String
            let offset: Int
            let hasMore: Bool
            let nextOffset: Int
            let totalLength: Int
        }
        let artifactId: String
        let runId: String
        let sha256: String
        let page: Content
    }

    private var isRunning: Bool { status?.state == "running" }

    private var activeIDs: [String] {
        (status?.activeRunIds ?? status?.activeRunId.map { [$0] } ?? [])
    }

    private var canStart: Bool {
        isRunning && !prompt.managementTrimmed.isEmpty &&
        (!workspace.managementTrimmed.isEmpty || !session.managementTrimmed.isEmpty) &&
        (waitTime.managementTrimmed.isEmpty || (Int(waitTime.managementTrimmed).map { $0 >= 0 } ?? false))
    }

    private var validArtifactRange: Bool {
        let offset = artifactOffset.managementTrimmed
        let limit = artifactLimit.managementTrimmed
        return (offset.isEmpty || (Int(offset).map { $0 >= 0 } ?? false)) &&
            (limit.isEmpty || (Int(limit).map { (1...16_000).contains($0) } ?? false))
    }

    var body: some View {
        VStack(spacing: 0) {
            ManagementPageHeader(title: "任务") {
                Button("新建任务…", systemImage: "plus") { showingStart = true }
                    .buttonStyle(.borderedProminent)
                    .disabled(!isRunning || request.active)
            }
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ManagementRequestFeedback(request: request)
                    if !isRunning && !waitingForService {
                        Label(status?.state == "stopped" ? "服务启动后可以派发或查询任务。" : "服务状态暂不可用。",
                              systemImage: "circle.dotted")
                            .foregroundStyle(.secondary)
                    }
                    if isRunning { activeRunList }
                    findRun
                    if !details.isEmpty { runDetails }
                    if !artifacts.isEmpty { runArtifacts }
                    if let artifact { artifactPreview(artifact) }
                    artifactSearch
                }
                .padding(22)
                .frame(maxWidth: 1050)
                .frame(maxWidth: .infinity, alignment: .top)
                .disabled(request.active)
            }
        }
        .sheet(isPresented: $showingStart) {
            ScrollView {
                createRun.padding(20)
            }
            .frame(width: 580)
            .frame(minHeight: 340, idealHeight: 475, maxHeight: 570)
            .interactiveDismissDisabled(request.active)
        }
        .task(id: status?.serviceEpoch) {
            if isRunning { loadWorkspaces() }
        }
        .onChange(of: backend) { _, _ in model = "" }
        .onChange(of: runID) {
            artifacts = []
            artifact = nil
            checkedSource = nil
            nextEventSequence = nil
        }
        .onChange(of: artifactLookup) { directArtifactPage = nil }
        .onChange(of: source) { _, _ in checkedSource = nil }
        .alert("将已核对的补丁应用到源目录？", isPresented: $confirmApply) {
            Button("取消", role: .cancel) {}
            Button("应用补丁", action: applyPatch)
        } message: { Text(source) }
        .confirmationDialog("结束选中的任务？", isPresented: Binding(
            get: { stopAction != nil }, set: { if !$0 { stopAction = nil } }
        )) {
            if let stopAction {
                Button(stopAction == "interrupt" ? "中断任务" : "取消任务", role: .destructive) {
                    stopRun(stopAction)
                }
            }
        } message: {
            Text(lookup.managementTrimmed)
        }
    }

    private var activeRunList: some View {
        ManagementSection(title: "进行中的任务") {
            if activeIDs.isEmpty {
                Label("当前没有进行中的任务。", systemImage: "list.bullet.rectangle")
                    .font(.callout).foregroundStyle(.secondary)
            }
            ForEach(activeIDs, id: \.self) { id in
                HStack(spacing: 10) {
                    Image(systemName: "clock").foregroundStyle(.indigo).accessibilityHidden(true)
                    Text(id).font(.system(.callout, design: .monospaced))
                        .lineLimit(1).truncationMode(.middle).help(id)
                    Spacer()
                    Button("查看任务") {
                        lookup = id
                        useRequestID = false
                        lookupRun()
                    }
                }
                .padding(9)
                .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 7))
            }
        }
    }

    private var createRun: some View {
        ManagementSection(title: "派发任务") {
            ManagementRequestFeedback(request: request)
            HStack {
                TextField("工作区登记名", text: $workspace).textFieldStyle(.roundedBorder)
                Menu("已登记工作区") {
                    if workspaces.isEmpty { Text("暂无可选工作区") }
                    ForEach(workspaces, id: \.self) { name in
                        Button(name) { workspace = name }
                    }
                    Divider()
                    Button("刷新工作区", action: loadWorkspaces).disabled(status?.state != "running")
                }
                .fixedSize()
            }
            TextField("继续会话 ID（可选）", text: $session).textFieldStyle(.roundedBorder)
            HStack {
                Picker("后端", selection: $backend) {
                    Text(session.managementTrimmed.isEmpty ? "默认后端" : "沿用会话").tag("")
                    ForEach(status?.backends.filter { $0.enabled } ?? []) { item in
                        Text(managementBackendName(item.id)).tag(item.id)
                    }
                }
                Picker("模式", selection: $profile) {
                    Text(session.managementTrimmed.isEmpty ? "默认（只读审查）" : "沿用会话").tag("")
                    Text("只读审查").tag("review")
                    Text("编辑工作副本").tag("edit")
                }
            }
            let defaultID = session.managementTrimmed.isEmpty ? status?.loadedDefaultBackend : nil
            let modelBackend = backend.isEmpty ? defaultID : backend
            let modelIDs = status?.backends.first(where: { $0.id == modelBackend && $0.loaded == true })?.allowedModels ?? []
            HStack {
                TextField("模型 ID（可选）", text: $model).textFieldStyle(.roundedBorder)
                if !modelIDs.isEmpty {
                    Menu("允许模型") {
                        ForEach(modelIDs, id: \.self) { id in Button(id) { model = id } }
                    }
                }
            }
            TextEditor(text: $prompt)
                .font(.body)
                .scrollContentBackground(.hidden)
                .frame(minHeight: 86)
                .padding(5)
                .background(.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 6))
                .accessibilityLabel("任务指令")
            DisclosureGroup("本次授权与派发选项") {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("按工作区规则自动应用补丁", isOn: $autoPatch)
                    TextField("授权已登记的命令 ID（可选）", text: $commandID).textFieldStyle(.roundedBorder)
                    TextField("请求 ID（留空时生成）", text: $requestID).textFieldStyle(.roundedBorder)
                    TextField("CLI 等待毫秒数（可选）", text: $waitTime).textFieldStyle(.roundedBorder)
                }
                .padding(.top, 8)
            }
            HStack {
                Spacer()
                Button("取消") { showingStart = false }.keyboardShortcut(.cancelAction)
                Button("派发任务", systemImage: "paperplane", action: startRun)
                    .buttonStyle(.borderedProminent)
                    .disabled(!canStart)
            }
        }
        .disabled(request.active)
    }

    private var findRun: some View {
        ManagementSection(title: "查询任务") {
            HStack {
                TextField(useRequestID ? "请求 ID" : "任务 ID", text: $lookup).textFieldStyle(.roundedBorder)
                Picker("查找方式", selection: $useRequestID) {
                    Text("任务 ID").tag(false)
                    Text("请求 ID").tag(true)
                }
                .labelsHidden()
                .fixedSize()
                Button("查状态", action: lookupRun).disabled(!isRunning || lookup.managementTrimmed.isEmpty)
            }
            HStack {
                Button("读取结果", action: readResult)
                Button("读取事件", action: readEvents)
            }
            .disabled(!isRunning || runID == nil)
            HStack {
                Spacer()
                ManagementMoreMenu(label: "结束任务") {
                    Button("中断任务…") { stopAction = "interrupt" }
                    Button("取消任务…", role: .destructive) { stopAction = "cancel" }
                }
            }
            .disabled(!isRunning || lookup.managementTrimmed.isEmpty)
            DisclosureGroup("事件分页") {
                HStack {
                    TextField("起始序号之后", text: $afterSequence).textFieldStyle(.roundedBorder)
                    TextField("每页条数", text: $eventLimit).textFieldStyle(.roundedBorder)
                }
                .padding(.top, 8)
            }
        }
    }

    private var runDetails: some View {
        let result = managementObject(details)
        return ManagementSection(title: "任务回执与详情") {
            if let id = result["runId"] as? String {
                LabeledContent("任务", value: id).textSelection(.enabled)
            }
            if let state = (result["state"] ?? result["runState"]) as? String {
                LabeledContent("状态", value: stateLabel(state))
            }
            if let model = (result["observedModel"] ?? result["selectedModel"]) as? String {
                LabeledContent("模型", value: model).textSelection(.enabled)
            }
            if let reported = result["agentReported"] as? [String], !reported.isEmpty {
                Text("模型回复").font(.subheadline.weight(.semibold))
                ManagementText(text: reported.joined(separator: "\n\n"))
            }
            if let events = result["events"] as? [[String: Any]] {
                ForEach(Array(events.enumerated()), id: \.offset) { _, event in
                    HStack {
                        if let seq = event["seq"] as? Int {
                            Text("#\(seq)").monospacedDigit().foregroundStyle(.secondary)
                        }
                        Text(event["type"] as? String ?? "事件").font(.callout)
                        Spacer()
                        Text(stateLabel(event["state"] as? String ?? "")).foregroundStyle(.secondary)
                    }
                }
                if let nextEventSequence {
                    Button("下一页事件") {
                        afterSequence = String(nextEventSequence)
                        readEvents()
                    }
                }
            }
            if result.isEmpty {
                ManagementText(text: details)
            } else {
                DisclosureGroup("完整回执") { ManagementText(text: details).padding(.top, 8) }
            }
        }
    }

    private func stateLabel(_ state: String) -> String {
        switch state {
        case "queued": "排队中"
        case "running": "运行中"
        case "completed": "已完成"
        case "waiting_approval": "等待批准"
        case "waiting_input": "等待回答"
        case "cancelled": "已取消"
        case "interrupted": "已中断"
        case "stopping": "正在停止"
        case "failed": "失败"
        case "timed_out": "超时"
        case "not_found": "未找到"
        case "ready": "基线一致"
        case "applied": "已应用"
        default: state
        }
    }

    private var runArtifacts: some View {
        ManagementSection(title: "工件") {
            ForEach(artifacts) { item in
                HStack {
                    Label(item.label ?? "文本工件", systemImage: item.isPatch ? "doc.badge.plus" : "doc.text")
                    Spacer()
                    Button("查看") { beginReading(item) }
                        .disabled(!isRunning)
                }
            }
        }
    }

    private var artifactSearch: some View {
        ManagementSection(title: "按工件 ID 读取") {
            HStack {
                TextField("工件 ID", text: $artifactLookup).textFieldStyle(.roundedBorder)
                Button("读取") {
                    readStandaloneArtifact(offset: Int(artifactOffset.managementTrimmed) ?? 0)
                }
                .disabled(!isRunning || artifactLookup.managementTrimmed.isEmpty || !validArtifactRange)
            }
            DisclosureGroup("读取范围") {
                HStack {
                    TextField("起始字符（默认 0）", text: $artifactOffset).textFieldStyle(.roundedBorder)
                    TextField("字符数（最多 16000）", text: $artifactLimit).textFieldStyle(.roundedBorder)
                }
                .padding(.top, 8)
            }
            if let item = directArtifactPage {
                LabeledContent("字符范围", value: "\(item.page.offset)–\(item.page.nextOffset) / \(item.page.totalLength)")
                if !item.page.text.isEmpty { ManagementText(text: item.page.text) }
                HStack {
                    if item.page.hasMore {
                        Button("下一页") { readStandaloneArtifact(offset: item.page.nextOffset) }
                            .disabled(!isRunning || !validArtifactRange)
                    }
                    Button("查询所属任务") {
                        lookup = item.runId
                        useRequestID = false
                        lookupRun()
                    }
                    .disabled(!isRunning)
                }
            }
        }
    }

    private func artifactPreview(_ item: RunArtifact) -> some View {
        ManagementSection(title: item.label ?? "文本工件") {
            if !artifactText.isEmpty { ManagementText(text: artifactText) }
            if let nextOffset {
                Button("读取下一页") { readArtifact(item, offset: nextOffset) }
            }
            if item.isPatch {
                ManagementPathField(title: "登记的源工作区目录", path: $source, selection: .directory)
                HStack {
                    Button("核对源文件基线", action: checkPatch)
                        .disabled(!patchVerified || !source.hasPrefix("/"))
                    Button("应用到源目录") { confirmApply = true }
                        .buttonStyle(.borderedProminent)
                        .disabled(!patchVerified || checkedSource != source)
                }
            }
        }
    }

    private var runID: String? {
        if useRequestID { return resolvedRequestID == lookup.managementTrimmed ? currentRunID : nil }
        return lookup.managementTrimmed.isEmpty ? nil : lookup.managementTrimmed
    }

    private func runCommand(_ args: [String], cwd: String? = nil) async throws -> String {
        try await client.command(["run"] + args + targetDataFlag(status, client) + ["--json"], cwd: cwd)
    }

    private func loadWorkspaces() {
        request.send({ try await runCommand(["workspaces"]) }) { text in
            let rows = managementObject(text)["workspaces"] as? [[String: Any]] ?? []
            workspaces = rows.compactMap { $0["name"] as? String }
        }
    }

    private func startRun() {
        let id = requestID.managementTrimmed.isEmpty ? UUID().uuidString.lowercased() : requestID.managementTrimmed
        var arguments = ["start", "--prompt=\(prompt)", "--client-request-id=\(id)"]
        for (key, value) in [("workspace", workspace), ("session-id", session), ("backend", backend),
                             ("model", model), ("wait-ms", waitTime), ("auto-command", commandID)] {
            if !value.managementTrimmed.isEmpty { arguments.append("--\(key)=\(value.managementTrimmed)") }
        }
        if !profile.isEmpty {
            arguments.append("--profile=\(profile)")
        } else if session.managementTrimmed.isEmpty {
            arguments.append("--profile=review")
        }
        if autoPatch { arguments.append("--auto-patch") }
        let command = arguments
        request.send({ try await runCommand(command) }, success: { output in
            details = output
            if let id = managementObject(output)["runId"] as? String {
                lookup = id
                currentRunID = id
                useRequestID = false
            }
            requestID = ""
            showingStart = false
            onChanged()
        }, notice: "任务已受理。")
    }

    private func lookupRun() {
        let byRequest = useRequestID
        let flag = byRequest ? "--client-request-id" : "--run-id"
        let id = lookup.managementTrimmed
        currentRunID = nil
        request.send({ try await runCommand(["get", "\(flag)=\(id)"]) }) { output in
            details = output
            currentRunID = managementObject(output)["runId"] as? String
            resolvedRequestID = byRequest ? id : nil
        }
    }

    private func readResult() {
        guard let runID else { return }
        request.send({ try await runCommand(["result", "--run-id=\(runID)"]) }) { output in
            details = output
            let object = managementObject(output)
            let rows = object["artifacts"] ?? []
            if let data = try? JSONSerialization.data(withJSONObject: rows) {
                artifacts = (try? JSONDecoder().decode([RunArtifact].self, from: data)) ?? []
            }
        }
    }

    private func readEvents() {
        guard let runID else { return }
        var arguments = ["events", "--run-id=\(runID)"]
        if !afterSequence.managementTrimmed.isEmpty { arguments.append("--after-seq=\(afterSequence.managementTrimmed)") }
        if !eventLimit.managementTrimmed.isEmpty { arguments.append("--limit=\(eventLimit.managementTrimmed)") }
        let command = arguments
        request.send({ try await runCommand(command) }) { output in
            details = output
            let page = managementObject(output)
            nextEventSequence = page["hasMore"] as? Bool == true ? page["nextSeq"] as? Int : nil
        }
    }

    private func stopRun(_ intent: String) {
        let id = lookup.managementTrimmed
        guard !id.isEmpty else { return }
        let flag = useRequestID ? "--client-request-id" : "--run-id"
        stopAction = nil
        request.send({ try await runCommand(["stop", "\(flag)=\(id)", "--intent=\(intent)"]) }) { output in
            details = output
            onChanged()
        }
    }

    private func beginReading(_ item: RunArtifact) {
        artifact = item
        artifactText = ""
        nextOffset = nil
        checkedSource = nil
        patchVerified = false
        readArtifact(item, offset: 0)
    }

    private func readArtifact(_ item: RunArtifact, offset: Int) {
        request.send({
            let result = try await fetchArtifact(item.id, offset: offset)
            guard result.sha256 == item.sha256, result.page.offset == offset else {
                throw ArtifactReceiptError()
            }
            artifactText += result.page.text
            nextOffset = result.page.hasMore ? result.page.nextOffset : nil
            if !result.page.hasMore {
                let digest = SHA256.hash(data: Data(artifactText.utf8)).map { String(format: "%02x", $0) }.joined()
                patchVerified = digest == item.sha256
                if !patchVerified { throw ArtifactReceiptError() }
            }
            return ""
        })
    }

    private func fetchArtifact(_ id: String, offset: Int, limit: Int? = nil) async throws -> ArtifactPage {
        var command = ["artifact", "--artifact-id=\(id)", "--offset=\(offset)"]
        if let limit { command.append("--limit-chars=\(limit)") }
        let raw = try await runCommand(command)
        guard let result = try? JSONDecoder().decode(ArtifactPage.self, from: Data(raw.utf8)),
              result.artifactId == id else {
            throw ArtifactReceiptError()
        }
        return result
    }

    private func readStandaloneArtifact(offset: Int) {
        let id = artifactLookup.managementTrimmed
        let limit = Int(artifactLimit.managementTrimmed)
        request.send({
            let result = try await fetchArtifact(id, offset: offset, limit: limit)
            directArtifactPage = result
            return ""
        }) { _ in
            artifactOffset = String(offset)
        }
    }

    private struct ArtifactReceiptError: LocalizedError {
        var errorDescription: String? { "工件回执与请求的标识、范围或摘要不符。" }
    }

    private func checkPatch() {
        guard let artifact, artifact.isPatch, patchVerified else { return }
        let root = source
        request.send({
            try await runCommand(["apply", "--artifact-id=\(artifact.id)", "--sha256=\(artifact.sha256)", "--check"], cwd: root)
        }) { output in
            details = output
            checkedSource = managementObject(output)["state"] as? String == "ready" ? root : nil
        }
    }

    private func applyPatch() {
        guard let artifact, artifact.isPatch, patchVerified, checkedSource == source else { return }
        let root = source
        request.send({
            try await runCommand(["apply", "--artifact-id=\(artifact.id)", "--sha256=\(artifact.sha256)"], cwd: root)
        }, success: { output in
            details = output
            checkedSource = nil
        }, notice: "补丁已应用。")
    }
}

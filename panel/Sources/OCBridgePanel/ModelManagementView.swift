import AppKit
import SwiftUI

private struct ModelListing: Decodable {
    let backendId: String
    let source: String
    let discoveredAt: String?
    let models: [ManagedModel]
    let unsupportedModels: [String]?
    let providerConfigFile: String?
    let restartRequired: Bool?
    let cacheError: String?
}

private struct ManagedModel: Decodable, Identifiable {
    let model: String
    let allowed: Bool
    let isDefault: Bool
    let configured: Bool?
    let verified: Bool?
    var id: String { model }

    private enum CodingKeys: String, CodingKey {
        case model, allowed, configured, verified
        case isDefault = "default"
    }
}

@MainActor
struct ModelManagementView: View {
    let client: BridgeClient
    let status: BridgeStatus?
    var onChanged: () -> Void = {}

    @State private var selectedBackend = "opencode"
    @State private var tab = Tab.allowed
    @State private var allowed: ModelListing?
    @State private var catalog: ModelListing?
    @State private var providerConfig: String?
    @State private var providerOverride: String?
    @State private var providerDraft = ""
    @State private var sourceFile: String?
    @State private var query = ""
    @State private var sheet: ModelSheet?
    @State private var pending: String?
    @State private var notice: String?
    @State private var errorMessage: String?

    private enum Tab: String, CaseIterable {
        case allowed = "允许列表"
        case catalog = "可用目录"
    }

    private enum ModelSheet: Identifiable {
        case add(model: String, source: String?)
        case remove(ManagedModel)

        var id: String {
            switch self {
            case .add(let model, _): "add-\(model)"
            case .remove(let model): "remove-\(model.id)"
            }
        }
    }

    init(client: BridgeClient, status: BridgeStatus?, onChanged: @escaping () -> Void = {}) {
        self.client = client
        self.status = status
        self.onChanged = onChanged
        _selectedBackend = State(initialValue: status?.defaultBackend ?? "opencode")
    }

    private var backends: [BridgeBackend] { status?.backends.filter(\.configured) ?? [] }
    private var backendIDs: [String] { backends.map(\.id) }
    private var hasSelectedBackend: Bool { backendIDs.contains(selectedBackend) }
    private var isOpencode: Bool { selectedBackend == "opencode" }
    private var currentListing: ModelListing? {
        let listing = tab == .allowed ? allowed : catalog
        return listing?.backendId == selectedBackend ? listing : nil
    }
    private var visibleModels: [ManagedModel] {
        let models = currentListing?.models ?? []
        let search = query.managementTrimmed
        return search.isEmpty ? models : models.filter { $0.model.localizedCaseInsensitiveContains(search) }
    }
    private var providerFlags: [String] {
        guard isOpencode, let path = providerOverride ?? providerConfig else { return [] }
        return ["--provider-config=\(path)"]
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    ManagementActionFeedback(pending: pending, notice: notice, errorMessage: errorMessage)

                    if status == nil {
                        ContentUnavailableView("等待读取后端配置", systemImage: "square.stack")
                    } else if backends.isEmpty {
                        ContentUnavailableView("请先配置一个后端", systemImage: "square.stack")
                    } else if hasSelectedBackend {
                        selectors
                        if isOpencode { providerFileOptions }
                        if tab == .catalog { catalogControls }
                        if let currentListing { modelRows(currentListing) }
                    }
                }
                .padding(24)
                .frame(maxWidth: 1050)
                .frame(maxWidth: .infinity, alignment: .top)
            }
        }
        .onChange(of: backendIDs, initial: true) { _, ids in
            guard !ids.isEmpty else { return }
            if !ids.contains(selectedBackend) {
                selectedBackend = status?.defaultBackend.flatMap { ids.contains($0) ? $0 : nil } ?? ids[0]
            } else if allowed == nil, pending == nil {
                refresh(resolveProvider: true)
            }
        }
        .onChange(of: selectedBackend) {
            allowed = nil
            catalog = nil
            providerConfig = nil
            providerOverride = nil
            providerDraft = ""
            sourceFile = nil
            query = ""
            refresh(resolveProvider: true)
        }
        .onChange(of: tab) {
            query = ""
            refresh()
        }
        .sheet(item: $sheet) { request in
            switch request {
            case .add(let model, let source):
                AddModelForm(backend: selectedBackend, model: model, source: source) { id, source, makeDefault in
                    var flags = source.map { ["--from=\($0)"] } ?? []
                    if makeDefault { flags += ["--default"] }
                    try await change("add", model: id, extra: flags, title: "加入允许列表")
                }
            case .remove(let model):
                RemoveModelForm(model: model, replacements: allowed?.models.filter { $0.id != model.id }.map(\.id) ?? []) { replacement in
                    let flags = replacement.map { ["--replacement=\($0)"] } ?? []
                    try await change("remove", model: model.id, extra: flags, title: "移除模型")
                }
            }
        }
    }

    private var header: some View {
        ManagementPageHeader(title: "模型") {
            Button {
                refresh(resolveProvider: true)
            } label: {
                Label("刷新", systemImage: "arrow.clockwise")
            }
            .disabled(!hasSelectedBackend || pending != nil)
            Button {
                sheet = .add(model: "", source: nil)
            } label: {
                Label("添加模型…", systemImage: "plus")
            }
            .buttonStyle(.borderedProminent)
            .disabled(!hasSelectedBackend || pending != nil)
        }
    }

    private var selectors: some View {
        HStack(spacing: 16) {
            Picker("后端", selection: $selectedBackend) {
                ForEach(backends) { backend in
                    Text(managementBackendName(backend.id)).tag(backend.id)
                }
            }
            .fixedSize()
            Picker("模型视图", selection: $tab) {
                ForEach(Tab.allCases, id: \.self) { item in Text(item.rawValue).tag(item) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize()
            Spacer()
        }
        .disabled(pending != nil)
    }

    private var providerFileOptions: some View {
        DisclosureGroup("供应商配置文件") {
            VStack(alignment: .leading, spacing: 8) {
                if let path = allowed?.providerConfigFile ?? catalog?.providerConfigFile ?? providerConfig {
                    Text(path)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
                ManagementPathField(title: "自选供应商文件路径", path: $providerDraft)
                HStack {
                    Button("使用此文件") {
                        providerOverride = providerDraft
                        refresh()
                    }
                    .disabled(providerDraft.isEmpty)
                    if providerOverride != nil {
                        Button("恢复配置中的文件") {
                            providerOverride = nil
                            providerDraft = ""
                            refresh(resolveProvider: true)
                        }
                    }
                }
            }
            .padding(.top, 8)
        }
        .disabled(pending != nil)
    }

    private var catalogControls: some View {
        HStack {
            if isOpencode {
                if sourceFile != nil {
                    Button("查看本地供应商") { refresh(newSource: .local) }
                }
                Button("预览来源文件…", action: selectSourceFile)
            } else {
                Button("查询在线目录") { refresh(online: true) }
            }
            Spacer()
            if let catalog {
                Text(sourceLabel(catalog))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
        .disabled(pending != nil)
    }

    private func sourceLabel(_ listing: ModelListing) -> String {
        switch listing.source {
        case "from_file": sourceFile.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "来源文件"
        case "local_provider": "本地供应商文件"
        case "sdk_catalog": listing.discoveredAt.map { "账户目录 · \(managementTime($0))" } ?? "账户目录"
        case "unavailable": "暂无目录缓存"
        default: "本地配置"
        }
    }

    private func modelRows(_ listing: ModelListing) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                if listing.restartRequired == true {
                    Label("配置有改动，重启后生效", systemImage: "arrow.clockwise.circle")
                        .font(.callout).foregroundStyle(.orange)
                }
                Spacer(minLength: 0)
                if listing.models.count > 1 {
                    TextField("搜索模型", text: $query)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 250)
                }
            }
            if let error = listing.cacheError {
                Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            }
            if let unsupported = listing.unsupportedModels, !unsupported.isEmpty {
                DisclosureGroup("当前桥接无法使用的模型标识") {
                    Text(unsupported.joined(separator: "、")).textSelection(.enabled).foregroundStyle(.secondary)
                }
            }
            if visibleModels.isEmpty {
                ContentUnavailableView(query.managementTrimmed.isEmpty ? "暂无模型" : "没有匹配的模型", systemImage: "magnifyingglass")
            } else {
                LazyVStack(spacing: 8) {
                    ForEach(visibleModels) { model in
                        modelRow(model)
                    }
                }
            }
        }
    }

    private func modelRow(_ model: ManagedModel) -> some View {
        let missingDeclaration = isOpencode && allowed?.models.first { $0.id == model.id }?.configured == false
        let importSource = tab == .catalog && catalog?.source == "from_file" ? sourceFile : nil
        return HStack(spacing: 10) {
            Image(systemName: model.isDefault ? "star.fill" : "cpu")
                .foregroundStyle(model.isDefault ? Color.accentColor : .secondary)
                .frame(width: 22).accessibilityHidden(true)
            Text(model.id).font(.callout.weight(.medium)).textSelection(.enabled)
            Spacer(minLength: 8)
            if model.isDefault {
                ManagementBadge(title: "默认", tint: .accentColor)
            } else if model.allowed, tab == .catalog {
                ManagementBadge(title: "已允许", tint: .green)
            }
            if model.configured == false {
                ManagementBadge(title: "缺少供应商声明", tint: .orange)
            }
            if model.verified == true {
                ManagementBadge(title: "已验收", tint: .green)
            }
            if !model.allowed {
                Button("加入允许列表…") {
                    sheet = .add(model: model.id, source: importSource)
                }
            } else {
                if !model.isDefault {
                    Button("设为默认") {
                        Task {
                            do { try await change("default", model: model.id, title: "设置默认模型") }
                            catch { errorMessage = error.localizedDescription }
                        }
                    }
                }
                Menu("更多") {
                    if missingDeclaration {
                        Button("导入供应商声明…") { sheet = .add(model: model.id, source: importSource) }
                    }
                    Button("移出允许列表…") { sheet = .remove(model) }
                }
                .fixedSize()
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.quaternary))
        .disabled(pending != nil)
    }

    private enum CatalogSource {
        case local
        case file(String)
    }

    private func selectSourceFile() {
        let picker = NSOpenPanel()
        picker.canChooseFiles = true
        picker.canChooseDirectories = false
        if picker.runModal() == .OK, let url = picker.url {
            refresh(newSource: .file(url.path))
        }
    }

    private func refresh(
        online: Bool = false,
        newSource: CatalogSource? = nil,
        resolveProvider: Bool = false
    ) {
        guard pending == nil, hasSelectedBackend else { return }
        pending = online ? "正在查询在线目录" : "正在读取模型"
        errorMessage = nil
        Task {
            defer { pending = nil }
            do {
                if isOpencode, resolveProvider {
                    let output = try await client.command(["backends", "show", "opencode", "--json"], useConfig: true)
                    providerConfig = try JSONDecoder().decode(BackendDetail.self, from: Data(output.utf8)).providerConfigFile
                }
                try await reload(online: online, newSource: newSource)
            } catch { errorMessage = error.localizedDescription }
        }
    }

    private func reload(online: Bool = false, newSource: CatalogSource? = nil) async throws {
        let args = ["models", "list", "--backend", selectedBackend, "--json"] + providerFlags
        let allowedOutput = try await client.command(args, useConfig: true)
        allowed = try JSONDecoder().decode(ModelListing.self, from: Data(allowedOutput.utf8))
        guard tab == .catalog else { return }
        let file: String?
        switch newSource {
        case .file(let path): file = path
        case .local: file = nil
        case nil: file = sourceFile
        }
        let sourceFlags = file.map { ["--from=\($0)"] } ?? []
        let catalogOutput = try await client.command(
            args + ["--available"] + (online ? ["--online"] : []) + sourceFlags,
            useConfig: true
        )
        let updated = try JSONDecoder().decode(ModelListing.self, from: Data(catalogOutput.utf8))
        catalog = updated
        sourceFile = file
    }

    private func change(_ action: String, model: String, extra: [String] = [], title: String) async throws {
        guard pending == nil else { return }
        guard !model.hasPrefix("-") else { throw ModelError.invalidIdentifier }
        pending = title
        notice = nil
        errorMessage = nil
        defer { pending = nil }
        let flags = ["models", action, "--backend", selectedBackend] + providerFlags + extra
        notice = try await client.command(flags + ["--", model], useConfig: true)
        onChanged()
        do { try await reload() }
        catch { errorMessage = error.localizedDescription }
    }

    private enum ModelError: LocalizedError {
        case invalidIdentifier
        var errorDescription: String? { "模型标识不能以短横线开头。" }
    }
}

@MainActor
private struct AddModelForm: View {
    let backend: String
    let save: (String, String?, Bool) async throws -> Void

    @State private var model: String
    @State private var source: String
    @State private var makeDefault = false
    @State private var saving = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    init(backend: String, model: String, source: String?, save: @escaping (String, String?, Bool) async throws -> Void) {
        self.backend = backend
        self.save = save
        _model = State(initialValue: model)
        _source = State(initialValue: source ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("添加 \(managementBackendName(backend)) 模型").font(.title2.weight(.semibold))
            Form {
                TextField("模型标识", text: $model, prompt: Text(backend == "opencode" ? "provider/model" : "后端原生模型 ID"))
                if backend == "opencode" {
                    ManagementFileField("导入来源（可选）", path: $source)
                    Toggle("同时设为默认模型", isOn: $makeDefault)
                }
            }
            .disabled(saving)
            ManagementActionFeedback(pending: saving ? "正在保存" : nil, notice: nil, errorMessage: errorMessage)
            HStack {
                Spacer()
                Button("取消", role: .cancel) { dismiss() }.disabled(saving)
                Button("添加") {
                    saving = true
                    errorMessage = nil
                    Task {
                        defer { saving = false }
                        do {
                            try await save(model.managementTrimmed, source.isEmpty ? nil : source, makeDefault)
                            dismiss()
                        } catch { errorMessage = error.localizedDescription }
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(saving || model.managementTrimmed.isEmpty)
            }
        }
        .padding(22)
        .frame(width: 515)
        .interactiveDismissDisabled(saving)
    }
}

@MainActor
private struct RemoveModelForm: View {
    let model: ManagedModel
    let replacements: [String]
    let save: (String?) async throws -> Void

    @State private var replacement = ""
    @State private var saving = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("移出允许列表").font(.title2.weight(.semibold))
            Text(model.id).textSelection(.enabled)
            if replacements.isEmpty {
                Text("请先添加另一模型，再移除当前模型。").foregroundStyle(.secondary)
            } else if model.isDefault {
                Picker("新的默认模型", selection: $replacement) {
                    Text("请选择").tag("")
                    ForEach(replacements, id: \.self) { Text($0).tag($0) }
                }
                .disabled(saving)
            }
            ManagementActionFeedback(pending: saving ? "正在保存" : nil, notice: nil, errorMessage: errorMessage)
            HStack {
                Spacer()
                Button("取消", role: .cancel) { dismiss() }.disabled(saving)
                Button("移除", role: .destructive) {
                    saving = true
                    errorMessage = nil
                    Task {
                        defer { saving = false }
                        do {
                            try await save(model.isDefault ? replacement : nil)
                            dismiss()
                        } catch { errorMessage = error.localizedDescription }
                    }
                }
                .disabled(saving || replacements.isEmpty || (model.isDefault && replacement.isEmpty))
            }
        }
        .padding(22)
        .frame(width: 448)
        .interactiveDismissDisabled(saving)
    }
}

import AppKit
import SwiftUI

struct ManagementPageHeader<Actions: View>: View {
    let title: String
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                heading
                Spacer(minLength: 12)
                actions()
            }
            VStack(alignment: .leading, spacing: 9) {
                heading
                HStack(spacing: 10, content: actions)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 22)
        .padding(.vertical, 15)
    }

    private var heading: some View {
        Text(title)
            .font(.system(size: 27, weight: .semibold))
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
    }
}

struct ManagementMoreMenu<Items: View>: View {
    let label: String
    @ViewBuilder let items: () -> Items

    var body: some View {
        Menu(content: items) {
            Image(systemName: "ellipsis.circle")
                .font(.title3)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(label)
        .accessibilityLabel(label)
    }
}

struct ManagementSection<Content: View>: View {
    let title: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(.headline)
            content()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.quaternary))
    }
}

struct ManagementPathField: View {
    enum Selection { case file, directory, save }
    let title: String
    @Binding var path: String
    var selection: Selection = .file
    var suggestedName = "bridge-config.json"

    var body: some View {
        HStack {
            TextField(title, text: $path)
                .textFieldStyle(.roundedBorder)
            Button("选取…", action: choose).accessibilityLabel("选取\(title)")
        }
    }

    private func choose() {
        if selection == .save {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = path.isEmpty ? suggestedName : URL(fileURLWithPath: path).lastPathComponent
            if panel.runModal() == .OK, let url = panel.url { path = url.path }
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = selection == .directory
        panel.canChooseFiles = selection == .file
        if panel.runModal() == .OK, let url = panel.url { path = url.path }
    }
}

@MainActor
final class ManagementRequest: ObservableObject {
    @Published private(set) var active = false
    @Published private(set) var error: String?
    @Published private(set) var notice: String?

    func send(
        _ action: @escaping () async throws -> String,
        success: @escaping (String) -> Void = { _ in },
        notice: String? = nil
    ) {
        guard !active else { return }
        active = true
        self.notice = nil
        error = nil
        Task {
            defer { active = false }
            do {
                success(try await action())
                self.notice = notice
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct ManagementRequestFeedback: View {
    @ObservedObject var request: ManagementRequest

    var body: some View {
        if request.active {
            ProgressView().controlSize(.small).accessibilityLabel("正在处理")
        }
        if let error = request.error {
            Label(error, systemImage: "exclamationmark.circle")
                .font(.callout).foregroundStyle(.red).textSelection(.enabled)
        }
        if let notice = request.notice {
            Label(notice, systemImage: "checkmark.circle")
                .font(.callout).foregroundStyle(.secondary)
        }
    }
}

struct ManagementText: View {
    let text: String

    var body: some View {
        ScrollView {
            Text(text)
                .font(.system(.callout, design: .monospaced))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
        }
        .frame(minHeight: 75, maxHeight: 270)
        .background(.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 7))
    }
}

func managementObject(_ text: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
}

func managementText(_ object: Any) -> String {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    else { return String(describing: object) }
    return String(decoding: data, as: UTF8.self)
}

func targetDataFlag(_ status: BridgeStatus?, _ client: BridgeClient) -> [String] {
    (client.dataPath ?? status?.dataDir).map { ["--data-dir=\($0)"] } ?? []
}

extension String {
    var managementTrimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

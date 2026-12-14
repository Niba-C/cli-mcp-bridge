import XCTest

final class PanelCheckUITests: XCTestCase {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().resolvingSymlinksInPath().path

    func text(_ app: XCUIApplication, _ value: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label == %@ OR value == %@", value, value)).firstMatch
    }

    func select(_ app: XCUIApplication, _ value: String) {
        let sidebar = app.windows.firstMatch
        let button = sidebar.buttons["navigation." + value]
        if button.exists { button.click() } else { text(app, value).click() }
    }

    struct Target: Decodable {
        let app: String
        let node: String
        let cli: String?
        let config: String
        let data: String
        let failedProbeConfig: String
        let failedProbeData: String
        let openCodeVersion: String
        let codeBuddyVersion: String
    }

    func readTarget() throws -> Target {
        let data = try Data(contentsOf: URL(fileURLWithPath: root + "/test-target.json"))
        return try JSONDecoder().decode(Target.self, from: data)
    }

    func launch(_ overrideData: String? = nil, config: String? = nil) throws -> XCUIApplication {
        let target = try readTarget()
        let app = XCUIApplication(url: URL(fileURLWithPath: target.app))
        app.launchArguments = ["--config", config ?? target.config, "--data-dir", overrideData ?? target.data]
        if let cli = target.cli { app.launchArguments += ["--node", target.node, "--cli", cli] }
        if app.state != .notRunning { app.terminate() }
        app.launch()
        return app
    }

    func capture(_ app: XCUIApplication, name: String) {
        let shot = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor
    func testNavigationWhileStarting() throws {
        continueAfterFailure = false
        let app = try launch()
        defer { app.terminate() }
        let start = app.buttons["启动服务"]
        XCTAssertTrue(start.waitForExistence(timeout: 8))
        capture(app, name: "启动前")
        start.click()
        select(app, "任务")
        XCTAssertTrue(app.buttons["新建任务…"].exists, "启动期间仍须显示任务页")
        XCTAssertTrue(text(app, "正在启动服务").exists, "任务页应保留启动进度")
        XCTAssertFalse(text(app, "服务启动后可以派发或查询任务。").exists)
        select(app, "审批")
        XCTAssertTrue(text(app, "正在启动服务").exists, "审批页应保留启动进度")
        select(app, "任务")
        XCTAssertTrue(app.buttons["新建任务…"].isHittable)
        select(app, "审批")
        XCTAssertTrue(app.radioButtons["待处理"].isHittable)
        XCTAssertTrue(text(app, "当前没有待处理的审批。").waitForExistence(timeout: 17))
        capture(app, name: "审批已加载")
    }

    @MainActor
    func testRefreshErrorKeepsPages() throws {
        continueAfterFailure = false
        let app = try launch(root + "/error-data")
        defer { app.terminate() }
        XCTAssertTrue(app.buttons["启动服务"].waitForExistence(timeout: 8))
        app.buttons["刷新"].click()
        XCTAssertTrue(text(app, "测试状态读取失败").waitForExistence(timeout: 8))
        XCTAssertTrue(text(app, "上次读取的状态").exists)
        select(app, "任务")
        XCTAssertTrue(app.buttons["新建任务…"].exists)
        XCTAssertTrue(text(app, "测试状态读取失败").exists)
        select(app, "审批")
        XCTAssertTrue(app.radioButtons["待处理"].exists)
        XCTAssertTrue(text(app, "测试状态读取失败").exists)
    }

    @MainActor
    func testInitialStatusErrorKeepsPages() throws {
        continueAfterFailure = false
        let app = try launch(root + "/initial-error-data")
        defer { app.terminate() }
        XCTAssertTrue(app.buttons["navigation.任务"].waitForExistence(timeout: 4))
        select(app, "任务")
        XCTAssertTrue(app.buttons["新建任务…"].exists)
        XCTAssertTrue(text(app, "正在读取状态").exists)
        XCTAssertTrue(text(app, "测试状态读取失败").waitForExistence(timeout: 10))
        select(app, "审批")
        XCTAssertTrue(app.radioButtons["待处理"].exists)
        XCTAssertTrue(text(app, "测试状态读取失败").exists)
        capture(app, name: "初次读取失败")
    }

    func assertVersion(_ app: XCUIApplication, _ id: String, _ label: String, file: StaticString = #filePath, line: UInt = #line) {
        let element = app.staticTexts.matching(NSPredicate(format: "identifier == %@ AND (label == %@ OR value == %@)", id, label, label)).firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 12), app.debugDescription, file: file, line: line)
    }

    @MainActor
    func testRealVersions() throws {
        continueAfterFailure = false
        let target = try readTarget()
        let original = try Data(contentsOf: URL(fileURLWithPath: target.config))
        let app = try launch()
        defer { app.terminate() }
        let openCode = "overview.version.opencode"
        let codeBuddy = "overview.version.codebuddy"
        assertVersion(app, openCode, "未探测")
        assertVersion(app, codeBuddy, "未探测")
        app.buttons["overview.probe.opencode"].click()
        assertVersion(app, openCode, "最近探测 \(target.openCodeVersion)")
        app.buttons["overview.probe.codebuddy"].click()
        assertVersion(app, codeBuddy, "最近探测 \(target.codeBuddyVersion)")
        capture(app, name: "概览实测 CLI 版本")

        select(app, "后端")
        assertVersion(app, "backend.detail.version.codebuddy", target.codeBuddyVersion)
        app.buttons["backend.opencode"].click()
        assertVersion(app, "backend.detail.version.opencode", target.openCodeVersion)
        capture(app, name: "后端实测 CLI 版本")

        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: target.config)), original)
        app.terminate()

        let failure = try launch(target.failedProbeData, config: target.failedProbeConfig)
        defer { failure.terminate() }
        assertVersion(failure, openCode, "未探测")
        select(failure, "后端")
        assertVersion(failure, "backend.detail.version.codebuddy", "未探测")
        let backend = failure.buttons["backend.opencode"]
        XCTAssertTrue(backend.wait(for: \.isEnabled, toEqual: true, timeout: 8))
        backend.click()
        assertVersion(failure, "backend.detail.version.opencode", "未探测")
        let check = failure.buttons["backend.probe.opencode"]
        XCTAssertTrue(check.wait(for: \.isEnabled, toEqual: true, timeout: 8))
        check.click()
        assertVersion(failure, "backend.detail.version.opencode", "探测失败")
        select(failure, "概览")
        assertVersion(failure, openCode, "探测失败")
        assertVersion(failure, codeBuddy, "未探测")
        capture(failure, name: "探测失败与未探测并列")
    }

    @MainActor
    func testBaselineVersions() throws {
        continueAfterFailure = false
        let target = try readTarget()
        let app = try launch()
        defer { app.terminate() }
        XCTAssertTrue(text(app, "锁定 2.4.3").waitForExistence(timeout: 10))
        XCTAssertTrue(text(app, "锁定 2.173.0").exists)
        app.buttons["检查 OpenCode 版本"].click()
        XCTAssertTrue(text(app, "锁定 2.4.3").exists)
        let cache = URL(fileURLWithPath: target.data + "/management/backends/opencode/probe.json")
        let hasCache = NSPredicate { _, _ in FileManager.default.fileExists(atPath: cache.path) }
        wait(for: [XCTNSPredicateExpectation(predicate: hasCache, object: nil)], timeout: 12)
        let check = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: cache)) as? [String: Any])
        XCTAssertEqual(check["observedVersion"] as? String, target.openCodeVersion)
        XCTAssertTrue(text(app, "观测 —").exists)
        capture(app, name: "旧版概览探测后仍显示锁定")
    }

    @MainActor
    func testRealServiceWindow() throws {
        continueAfterFailure = false
        let app = try launch()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        let start = app.buttons["启动服务"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        capture(app, name: "概览")
        start.click()
        select(app, "审批")
        XCTAssertTrue(app.radioButtons["待处理"].exists)
        XCTAssertTrue(text(app, "正在启动服务").exists)
        select(app, "任务")
        XCTAssertTrue(app.buttons["新建任务…"].exists)
        XCTAssertTrue(text(app, "当前没有进行中的任务。").waitForExistence(timeout: 20))
        select(app, "审批")
        XCTAssertTrue(text(app, "当前没有待处理的审批。").waitForExistence(timeout: 10))
        app.menuBars.menuBarItems["Window"].click()
        app.menuItems["Move & Resize"].hover()
        let left = app.menuItems["_zoomLeft:"]
        XCTAssertTrue(left.waitForExistence(timeout: 4))
        left.click()
        let narrow = NSPredicate { _, _ in window.frame.width <= 810 }
        wait(for: [XCTNSPredicateExpectation(predicate: narrow, object: nil)], timeout: 5)
        XCTAssertLessThanOrEqual(window.frame.width, 810)
        XCTAssertTrue(app.radioButtons["审批模型"].isHittable)
        capture(app, name: "小窗口审批")
        app.radioButtons["审批模型"].click()
        XCTAssertTrue(text(app, "已保存模式").waitForExistence(timeout: 7))
        window.buttons["_XCUI:CloseWindow"].click()
        XCTAssertTrue(window.wait(for: \.exists, toEqual: false, timeout: 6))
        app.launch()
        XCTAssertTrue(text(app, "服务运行中").waitForExistence(timeout: 12))
        select(app, "任务")
        XCTAssertTrue(text(app, "当前没有进行中的任务。").waitForExistence(timeout: 10))
    }
}

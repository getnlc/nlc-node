import AppKit
import Darwin
import Foundation
import WebKit

// NLC Node menu-bar app. Starts the Node host, shows a connected / paused / offline dot in the menu bar,
// opens the Node window (a loopback page served by the host, piece K), registers launch at login, and keeps one instance.

let windowPath = "/"
let bundleIdentifier = "com.nlc.node"
let launchAgentLabel = "com.nlc.node"

struct ReadyRecord: Decodable {
    let state: String
    let pid: Int32
    let launchId: String
}

struct EndpointRecord: Decodable {
    let port: Int
}

let stateRoot = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/NLC Node")

func readyRecord() -> ReadyRecord? {
    guard let data = try? Data(contentsOf: stateRoot.appendingPathComponent("ready.json")) else { return nil }
    return try? JSONDecoder().decode(ReadyRecord.self, from: data)
}

func processIsAlive(_ pid: Int32) -> Bool {
    if pid <= 0 { return false }
    return kill(pid, 0) == 0 || errno == EPERM
}

func hostIsLive() -> Bool {
    if let record = readyRecord(), record.state == "ready", processIsAlive(record.pid) { return true }
    return false
}

func windowURL() -> URL? {
    // A port left behind by a Node that is gone may belong to another program by now.
    guard let record = readyRecord(), processIsAlive(record.pid),
          let data = try? Data(contentsOf: stateRoot.appendingPathComponent("endpoint.json")),
          let endpoint = try? JSONDecoder().decode(EndpointRecord.self, from: data),
          endpoint.port > 0, endpoint.port <= 65535 else { return nil }
    return URL(string: "http://127.0.0.1:\(endpoint.port)\(windowPath)")
}

// The window's key, from the Node's private token file. It goes to the page as a message, in memory only, never in an address.
func windowKey() -> String? {
    guard let text = try? String(contentsOf: stateRoot.appendingPathComponent("token"), encoding: .utf8) else { return nil }
    let key = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return key.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil ? key : nil
}

// In verification runs it only records the address it would open, so a build machine opens no window.
func openWindow(recordOnly: Bool) {
    guard let url = windowURL() else { return }
    if recordOnly {
        try? url.absoluteString.write(to: stateRoot.appendingPathComponent("last-open.txt"), atomically: true, encoding: .utf8)
        return
    }
    NodeWindow.shared.show(url)
}

// The Node window: the approved 422 x 372 flyout under the menu-bar icon holding the host's loopback page.
// It follows the system light / dark setting by itself and never opens a browser tab.
final class NodeWindow: NSObject, WKNavigationDelegate, WKScriptMessageHandler, NSWindowDelegate {
    static let shared = NodeWindow()
    let popover = NSPopover()
    var webView: WKWebView?
    weak var anchor: NSStatusBarButton?
    // OpenSky's settings have a window of their own beside the popover; there is only ever one.
    var settingsWindow: NSWindow?
    var settingsView: WKWebView?
    var settingsAskedToClose = false

    func makeView(width: CGFloat, height: CGFloat) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(self, name: "node")
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: configuration)
        view.navigationDelegate = self
        view.setValue(false, forKey: "drawsBackground")
        return view
    }

    func settingsURL(_ url: URL) -> URL { URL(string: url.absoluteString + "#opensky") ?? url }

    func openSettings() {
        if let window = settingsWindow {
            window.deminiaturize(nil)
            window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
            return
        }
        guard let url = windowURL() else { return }
        let view = makeView(width: 768, height: 500)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 768, height: 500), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "OpenSky"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = view
        window.center()
        settingsWindow = window
        settingsView = view
        settingsAskedToClose = false
        view.load(URLRequest(url: settingsURL(url)))
        // While it is open it has its own place in the Dock, like any program.
        NSApplication.shared.setActivationPolicy(.regular)
        window.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    // Closed by its title bar: the page is asked first, so that OpenSky hears of it. Asked twice, it just closes.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if settingsAskedToClose { return true }
        settingsAskedToClose = true
        settingsView?.evaluateJavaScript("window.nlcNode && window.nlcNode('close')", completionHandler: nil)
        return false
    }

    func windowWillClose(_ notification: Notification) {
        settingsView?.configuration.userContentController.removeScriptMessageHandler(forName: "node")
        settingsView = nil
        settingsWindow = nil
        NSApplication.shared.setActivationPolicy(.accessory)
    }

    private let flyoutWidth: CGFloat = 422
    private let flyoutMinHeight: CGFloat = 260
    private let flyoutMaxHeight: CGFloat = 620
    private var currentFlyoutHeight: CGFloat = 320

    private func clampedFlyoutHeight(_ requested: CGFloat) -> CGFloat {
        let visibleHeight = (anchor?.window?.screen ?? NSScreen.main)?.visibleFrame.height ?? (flyoutMaxHeight + 48)
        let screenMax = max(flyoutMinHeight, min(flyoutMaxHeight, visibleHeight - 48))
        return max(flyoutMinHeight, min(screenMax, requested))
    }

    private func resizePopover(requestedHeight: CGFloat) {
        let clamped = clampedFlyoutHeight(requestedHeight)
        currentFlyoutHeight = clamped
        popover.contentSize = NSSize(width: flyoutWidth, height: clamped)
    }

    func show(_ url: URL) {
        let initialHeight = clampedFlyoutHeight(currentFlyoutHeight)
        if webView == nil {
            let view = makeView(width: flyoutWidth, height: initialHeight)
            let controller = NSViewController()
            controller.view = view
            popover.contentViewController = controller
            popover.contentSize = NSSize(width: flyoutWidth, height: initialHeight)
            popover.behavior = .transient
            webView = view
        } else {
            popover.contentSize = NSSize(width: flyoutWidth, height: initialHeight)
        }
        // A Node that was started again has a new port: the window follows it.
        if webView?.url?.port != url.port { webView?.load(URLRequest(url: url)) }
        guard let button = anchor else { return }
        NSApplication.shared.activate(ignoringOtherApps: true)
        // Asked for again, it stays open.
        if !popover.isShown { popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY) }
        // Verification runs read this to see that the window really opened under the menu-bar icon.
        try? "shown=\(popover.isShown)".write(to: stateRoot.appendingPathComponent("window-shown.txt"), atomically: true, encoding: .utf8)
    }

    // The page asks for its key, or says that its Node stopped. Only the page of the Node that is running now gets the key. The key is read
    // before the port: the Node removes its old port before it makes a new key, so a new key can never go to an old port.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let text = message.body as? String else { return }
        let asking = message.webView
        let inSettings = asking != nil && asking === settingsView
        if text == "dismiss" { if inSettings { settingsWindow?.close() } else { popover.performClose(nil) } }
        if text == "opensky" && !inSettings {
            openSettings()
            if settingsWindow != nil {
                asking?.evaluateJavaScript("window.nlcNode && window.nlcNode('opensky')", completionHandler: nil)
                popover.performClose(nil)
            }
        }
        if text == "key" {
            let origin = message.frameInfo.securityOrigin
            guard let key = windowKey(), let url = windowURL() else { return }
            let target = inSettings ? settingsURL(url) : url
            // The page of an earlier Node is loaded again from the one that is running. The answer goes to the frame that asked, so it
            // cannot reach a page that was loaded in the meantime.
            guard origin.protocol == "http", origin.host == "127.0.0.1", origin.port == url.port else { asking?.load(URLRequest(url: target)); return }
            asking?.evaluateJavaScript("window.nlcNode && window.nlcNode('key:\(key)')", in: message.frameInfo, in: .page, completionHandler: nil)
        }
        if text == "reopen", let url = windowURL() {
            let target = inSettings ? settingsURL(url) : url
            asking?.load(URLRequest(url: target))
        }
        if !inSettings, text.hasPrefix("height:"), let parsed = Double(text.dropFirst(7)), parsed > 0 {
            resizePopover(requestedHeight: CGFloat(parsed))
        }
    }

    // Records that the page finished loading inside the window (its title), for verification runs.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === settingsView { return }
        webView.evaluateJavaScript("document.title") { value, _ in
            try? "loaded title=\(value as? String ?? "")".write(to: stateRoot.appendingPathComponent("window-loaded.txt"), atomically: true, encoding: .utf8)
        }
    }

    // Links that leave the window (NLC Central, Finder) open outside it, never inside the small window.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let target = action.request.url, target.host != "127.0.0.1", action.navigationType == .linkActivated {
            NSWorkspace.shared.open(target)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

enum Indicator: String {
    case connected, paused, offline
}

// The host writes indicator.json ({"state":"connected"|"paused"|"offline"}) when the connection changes and at least every 20 seconds.
// A missing or stale file, or a host that is not running, shows as offline.
func currentIndicator() -> Indicator {
    guard hostIsLive() else { return .offline }
    let file = stateRoot.appendingPathComponent("indicator.json")
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: file.path),
          let modified = attributes[.modificationDate] as? Date,
          Date().timeIntervalSince(modified) <= 60,
          let data = try? Data(contentsOf: file),
          let text = String(data: data, encoding: .utf8) else { return .offline }
    if text.contains("\"state\":\"connected\"") { return .connected }
    if text.contains("\"state\":\"paused\"") { return .paused }
    return .offline
}

func launchAgentURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/LaunchAgents/\(launchAgentLabel).plist")
}

// Launch at login for this user: a LaunchAgent that starts this app quietly (no window).
func installLaunchAtLogin() {
    guard let executable = Bundle.main.executablePath else { return }
    let plist: [String: Any] = [
        "Label": launchAgentLabel,
        "ProgramArguments": [executable, "--background"],
        "RunAtLoad": true,
        "KeepAlive": ["SuccessfulExit": false],
        "ThrottleInterval": 5,
        "LimitLoadToSessionType": "Aqua",
        "ProcessType": "Interactive",
    ]
    guard let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) else { return }
    let destination = launchAgentURL()
    if let existing = try? Data(contentsOf: destination), existing == data { return }
    try? FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? data.write(to: destination, options: .atomic)
}

func removeLaunchAtLogin() {
    try? FileManager.default.removeItem(at: launchAgentURL())
}

func showNotReady() {
    let alert = NSAlert()
    alert.messageText = "NLC Node is not ready yet. Please try again."
    alert.alertStyle = .warning
    alert.runModal()
}

func startHostAndWait() -> Bool {
    guard let host = Bundle.main.url(forAuxiliaryExecutable: "NLC Node Host") else { return false }
    let launchId = UUID().uuidString
    let process = Process()
    process.executableURL = host
    process.arguments = ["--launch-id", launchId]
    do { try process.run() } catch { return false }
    // As on Windows: up to a minute, a Node that ends is noticed at once, and another one that is starting already is waited for.
    for _ in 0..<600 {
        let ended = !process.isRunning
        let record = readyRecord()
        if let record = record, record.state == "ready", record.pid == process.processIdentifier, record.launchId == launchId {
            return true
        }
        if ended {
            if hostIsLive() { return true }
            guard let record = record, processIsAlive(record.pid) else { return false }
        }
        Thread.sleep(forTimeInterval: 0.1)
    }
    return false
}

func stopHost() {
    guard let host = Bundle.main.url(forAuxiliaryExecutable: "NLC Node Host") else { return }
    let process = Process()
    process.executableURL = host
    process.arguments = ["--stop"]
    do { try process.run() } catch { return }
    process.waitUntilExit()
}

func dot(_ color: NSColor) -> NSImage {
    let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in
        color.setFill()
        NSBezierPath(ovalIn: rect.insetBy(dx: 4, dy: 4)).fill()
        return true
    }
    image.isTemplate = false
    return image
}

final class MenuBarController: NSObject {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let header = NSMenuItem(title: "NLC Node", action: nil, keyEquivalent: "")
    var shown: Indicator? = nil

    func start() {
        header.isEnabled = false
        let menu = NSMenu()
        menu.addItem(header)
        menu.addItem(NSMenuItem.separator())
        let open = NSMenuItem(title: "Open NLC Node", action: #selector(openFromMenu), keyEquivalent: "")
        open.target = self
        menu.addItem(open)
        let quit = NSMenuItem(title: "Quit NLC Node", action: #selector(quitFromMenu), keyEquivalent: "")
        quit.target = self
        menu.addItem(quit)
        item.menu = menu
        NodeWindow.shared.anchor = item.button
        refresh()
        Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.refresh() }
    }

    func refresh() {
        let indicator = currentIndicator()
        if indicator == shown { return }
        shown = indicator
        let color: NSColor = indicator == .connected ? .systemGreen : indicator == .paused ? .systemGray : .systemRed
        item.button?.image = dot(color)
        item.button?.toolTip = "NLC Node - \(indicator.rawValue)"
        header.title = "NLC Node - \(indicator.rawValue)"
        try? indicator.rawValue.write(to: stateRoot.appendingPathComponent("tray.txt"), atomically: true, encoding: .utf8)
    }

    @objc func openFromMenu() { openWindow(recordOnly: false) }

    @objc func quitFromMenu() {
        stopHost()
        NSApplication.shared.terminate(nil)
    }
}

let arguments = CommandLine.arguments
let verificationRun = arguments.contains("--verify")
let backgroundRun = arguments.contains("--background")

if arguments.contains("--uninstall-login") {
    removeLaunchAtLogin()
    exit(0)
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)

// Single instance: a second launch shows the existing window and starts nothing new.
if !verificationRun {
    let me = NSRunningApplication.current.processIdentifier
    let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier)
        .filter { $0.processIdentifier != me }
    if !others.isEmpty {
        // The copy already running shows its own window; this launch only asks it to.
        if !backgroundRun { DistributedNotificationCenter.default().postNotificationName(NSNotification.Name("com.nlc.node.show"), object: nil, userInfo: nil, deliverImmediately: true) }
        exit(0)
    }
}

installLaunchAtLogin()

let hostWasRunning = hostIsLive()
if !hostWasRunning && !startHostAndWait() {
    if !verificationRun { showNotReady() }
    exit(1)
}

if verificationRun {
    if hostWasRunning { openWindow(recordOnly: true) }
    exit(0)
}

let menuBar = MenuBarController()
menuBar.start()
// Tells the Node that this launcher hands over the key, so it is not taken for an older one and restarted. The Node waits 15 seconds for
// this, so one that could not be written is written again two seconds later.
func reportLauncher() {
    do {
        try "{\"window\":2,\"pid\":\(ProcessInfo.processInfo.processIdentifier)}".write(to: stateRoot.appendingPathComponent("launcher.json"), atomically: true, encoding: .utf8)
    } catch {
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { reportLauncher() }
    }
}
reportLauncher()
DistributedNotificationCenter.default().addObserver(forName: NSNotification.Name("com.nlc.node.show"), object: nil, queue: .main) { _ in openWindow(recordOnly: false) }
if !backgroundRun { DispatchQueue.main.async { openWindow(recordOnly: false) } }
application.run()

import AppKit
import UniformTypeIdentifiers
import WebKit

/// The presenter window: one web view running web/index.html, which shows the current slide,
/// the next one, notes and the slide strip. It opens decks, saves them and owns the audience
/// window the presenter opens with `window.open`.
final class PresenterWindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let webView: PresenterWebView
    private(set) var audience: AudienceWindowController?

    /// The deck on screen.
    private(set) var current: Current?
    struct Current {
        let root: URL, entry: URL, folder: DeckFolder?, inPlace: Bool
        var name: String { entry.lastPathComponent }
    }

    var selfTest: SelfTest?
    private var ready = false
    private var queued: [() -> Void] = []
    private var accessing: [URL] = []
    private var activity: NSObjectProtocol?
    private var askedFolder: URL?
    private var lastLoaded: [String: Any] = [:]

    init() {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(DeckServer.shared, forURLScheme: DeckServer.scheme)
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.preferences.isElementFullscreenEnabled = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.suppressesIncrementalRendering = false
        webView = PresenterWebView(frame: .zero, configuration: config)
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        webView.setValue(false, forKey: "drawsBackground")
        webView.allowsMagnification = false

        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .visible
        window.minSize = NSSize(width: 900, height: 600)
        window.tabbingMode = .disallowed
        window.backgroundColor = Theme.windowBackground
        window.isReleasedWhenClosed = false
        window.setFrameAutosaveName("PresenterWindow")
        if window.frame.origin == .zero { window.center() }
        window.contentView = webView
        window.title = "Deck Presenter"
        super.init(window: window)
        window.delegate = self

        config.userContentController.add(WeakScriptHandler(self), name: "presenter")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.onFileDrop = { [weak self] url in self?.open(url) }
        webView.onDragHint = { [weak self] on in self?.call("Presenter.dragHint(\(on))") }
        DeckServer.shared.onDenied = { [weak self] file in self?.askForFolder(containing: file) }
        Theme.apply(to: window)
        webView.load(URLRequest(url: DeckServer.appURL("index.html")))
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: Opening decks

    func showOpenPanel() {
        guard let window else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.html, .zip, .folder]
        panel.message = "Choose a deck: an HTML file, a folder exported with its media, or a .zip export."
        panel.prompt = "Open"
        if let c = current { panel.directoryURL = c.folder?.url ?? c.root }
        panel.beginSheetModal(for: window) { [weak self] r in
            guard r == .OK, let url = panel.url else { return }
            self?.open(url)
        }
    }

    /// Opens a file, folder or zip: presents it, or shows the picker when a folder holds several decks.
    func open(_ url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        whenReady { [weak self] in
            DispatchQueue.global(qos: .userInitiated).async {
                let target = DeckLibrary.resolve(url)
                DispatchQueue.main.async {
                    guard let self else { return }
                    switch target {
                    case .failure(let msg):
                        if scoped { url.stopAccessingSecurityScopedResource() }
                        self.call("Presenter.error(\(Self.js(msg)))")
                        self.selfTest?.failed(msg)
                    case .pick(let folder, let inPlace):
                        self.adopt(url, scoped: scoped)
                        Recents.add(url); self.refreshRecents()
                        self.picking = (folder, inPlace)
                        self.call("Presenter.showPicker(\(Self.js(folder.json)))")
                        self.selfTest?.pickerShown(folder)
                    case .deck(let root, let entry, let folder, let inPlace):
                        self.adopt(url, scoped: scoped)
                        Recents.add(url); self.refreshRecents()
                        self.present(root: root, entry: entry, folder: folder, inPlace: inPlace)
                    }
                }
            }
        }
    }

    private var picking: (DeckFolder, Bool)?

    /// Keeps a security-scoped URL open for as long as its deck is on screen.
    private func adopt(_ url: URL, scoped: Bool) {
        accessing.forEach { $0.stopAccessingSecurityScopedResource() }
        accessing = scoped ? [url] : []
        askedFolder = nil
    }

    func present(root: URL, entry: URL, folder: DeckFolder?, inPlace: Bool) {
        FolderAccess.reopen(containing: root).map { accessing.append($0) }
        let token = DeckServer.shared.register(root: root)
        guard let url = DeckServer.shared.url(token: token, file: entry) else {
            call("Presenter.error(\(Self.js("“\(entry.lastPathComponent)” could not be opened.")))")
            return
        }
        current = Current(root: root, entry: entry, folder: folder, inPlace: inPlace)
        var name = entry.deletingPathExtension().lastPathComponent
        if name.lowercased() == "index" { name = entry.deletingLastPathComponent().lastPathComponent }
        var deck: [String: Any] = ["url": url.absoluteString, "name": entry.lastPathComponent, "title": name,
                                   "id": entry.path, "path": entry.path, "inPlace": inPlace]
        if let folder { deck["folder"] = folder.json }
        window?.title = name
        window?.subtitle = folder.map { DeckLibrary.display($0.url) } ?? DeckLibrary.display(entry.deletingLastPathComponent())
        window?.representedURL = entry
        if selfTest == nil { NSDocumentController.shared.noteNewRecentDocumentURL(folder?.url ?? entry) }
        call("Presenter.loadDeck(\(Self.js(deck)))")
    }

    private func reloadCurrent() {
        guard let c = current else { return }
        present(root: c.root, entry: c.entry, folder: c.folder, inPlace: c.inPlace)
    }

    /// A sandboxed build can read the deck file the user chose but not the images beside it.
    /// Ask once for the folder, then remember the permission.
    private func askForFolder(containing file: URL) {
        guard let c = current, let window, askedFolder == nil, window.attachedSheet == nil else { return }
        let folder = c.root
        askedFolder = folder
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.directoryURL = folder
        panel.prompt = "Allow"
        panel.message = "To show this deck’s images and videos, Deck Presenter needs access to the folder “\(folder.lastPathComponent)”. Choose it and click Allow."
        panel.beginSheetModal(for: window) { [weak self] r in
            guard r == .OK, let url = panel.url else { return }
            FolderAccess.remember(url)
            if url.startAccessingSecurityScopedResource() { self?.accessing.append(url) }
            self?.reloadCurrent()
        }
    }

    // MARK: Bridge

    func call(_ script: String) {
        whenReady { [weak self] in self?.webView.evaluateJavaScript(script) { _, err in
            if let err { NSLog("Deck Presenter: script failed: %@", err.localizedDescription) }
        } }
    }

    func command(_ name: String, _ arg: Any? = nil) {
        let a = arg.map { Self.js($0) } ?? "undefined"
        call("Presenter.command(\(Self.js(name)), \(a))")
    }

    private func whenReady(_ f: @escaping () -> Void) {
        if ready { f() } else { queued.append(f) }
    }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        // Only the presenter page itself may drive the app.
        guard message.webView === webView, message.frameInfo.isMainFrame,
              message.frameInfo.request.url?.path.hasPrefix("/app/") == true,
              let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        switch cmd {
        case "ready":
            ready = true
            let initial: [String: Any] = ["store": PresenterStore.all, "recent": Recents.json(), "native": true]
            webView.evaluateJavaScript("Presenter.init(\(Self.js(initial)))")
            let q = queued; queued = []
            q.forEach { $0() }
        case "open":
            showOpenPanel()
        case "openPath":
            guard let p = body["path"] as? String else { return }
            let url = Recents.urls().first { $0.path == p } ?? URL(fileURLWithPath: p)
            open(url)
        case "openEntry":
            guard let p = body["entry"] as? String, let (folder, inPlace) = picking ?? current.flatMap({ c in c.folder.map { ($0, c.inPlace) } }),
                  let item = folder.items.first(where: { $0.url.path == p }) else { return }
            picking = (folder, inPlace)
            present(root: folder.url, entry: item.url, folder: folder, inPlace: inPlace)
        case "store":
            guard let k = body["key"] as? String else { return }
            PresenterStore.set(k, body["value"] as? String)
        case "save":
            save(html: body["html"] as? String, suggested: body["name"] as? String, missed: body["missed"] as? Int ?? 0, copy: false)
        case "saveCopy":
            save(html: body["html"] as? String, suggested: body["name"] as? String, missed: body["missed"] as? Int ?? 0, copy: true)
        case "audienceOpening":
            AudienceWindowController.pendingPlacement = window?.screen
        case "focusAudience":
            audience?.window?.makeKeyAndOrderFront(nil)
        case "audienceFullscreen":
            audience?.toggleFullScreen()
        case "audienceExitFullscreen":
            audience?.exitFullScreen()
        case "closeAudience":
            audience?.close()
        case "appearance":
            if let v = body["value"] as? String { Theme.set(v) }
        case "loaded":
            lastLoaded = body
            if body["error"] == nil { NSApp.mainMenu?.update() }
            selfTest?.loaded(body)
        case "audienceReady":
            selfTest?.audienceReady()
        default:
            break
        }
    }

    // MARK: Saving

    private func save(html: String?, suggested: String?, missed: Int, copy: Bool) {
        guard let html, let c = current, let data = html.data(using: .utf8) else { return }
        if let path = selfTest?.saveTarget {
            do { try data.write(to: URL(fileURLWithPath: path), options: .atomic); selfTest?.savedCopy(path) }
            catch { selfTest?.failed("save failed: \(error.localizedDescription)") }
            return
        }
        if copy || !c.inPlace {
            guard let window else { return }
            let panel = NSSavePanel()
            panel.allowedContentTypes = [.html]
            panel.directoryURL = c.inPlace ? c.entry.deletingLastPathComponent() : nil
            panel.nameFieldStringValue = suggested ?? "Deck (edited).html"
            panel.message = c.inPlace ? "Save a copy of the deck with your changes. Keep it in the same folder so its images and videos still load."
                                      : "This deck was opened from a .zip. Save it into the folder you want to keep it in."
            panel.beginSheetModal(for: window) { [weak self] r in
                guard r == .OK, let url = panel.url else { return }
                do {
                    try data.write(to: url, options: .atomic)
                    self?.call("Presenter.saved(\(Self.js(["inPlace": false, "name": url.lastPathComponent, "missed": missed])))")
                } catch {
                    self?.showError("The deck could not be saved.", error)
                }
            }
            return
        }
        do {
            try DeckLibrary.backup(c.entry)
            try data.write(to: c.entry, options: .atomic)
            call("Presenter.saved(\(Self.js(["inPlace": true, "name": c.name, "missed": missed])))")
            reloadCurrent()
        } catch {
            showError("“\(c.name)” could not be saved.", error)
        }
    }

    private func showError(_ title: String, _ error: Error) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = error.localizedDescription
        if let window { alert.beginSheetModal(for: window) } else { alert.runModal() }
    }

    func refreshRecents() { call("Presenter.setRecent(\(Self.js(Recents.json())))") }

    // MARK: Audience window

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if url.scheme == "http" || url.scheme == "https" || url.scheme == "mailto" {
            NSWorkspace.shared.open(url)
            return nil
        }
        audience?.close()
        let a = AudienceWindowController(configuration: configuration, near: window?.screen,
                                         windowed: selfTest != nil)
        a.onClose = { [weak self, weak a] in
            guard let self, self.audience === a else { return }
            self.audience = nil
            self.endActivity()
            self.call("Presenter.audienceClosed()")
            self.window?.makeKeyAndOrderFront(nil)
        }
        audience = a
        a.show()
        beginActivity()
        // Keep the presenter in front on the laptop screen when the audience has its own display.
        if a.covering { window?.makeKeyAndOrderFront(nil) }
        NSApp.mainMenu?.update()
        return a.webView
    }

    func swapDisplays() {
        guard let a = audience, let pw = window else { return }
        a.swap(with: pw)
    }

    private func beginActivity() {
        guard activity == nil else { return }
        activity = ProcessInfo.processInfo.beginActivity(options: [.idleDisplaySleepDisabled, .userInitiated],
                                                         reason: "Presenting a deck")
    }

    private func endActivity() {
        if let a = activity { ProcessInfo.processInfo.endActivity(a) }
        activity = nil
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        let main = action.targetFrame?.isMainFrame ?? false
        if !main { return decisionHandler(.allow) }       // the deck views and anything a deck embeds
        if url.scheme == DeckServer.scheme && url.path.hasPrefix("/app/") { return decisionHandler(.allow) }
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ready = false
        audience?.close()
        webView.load(URLRequest(url: DeckServer.appURL("index.html")))
        if let c = current { present(root: c.root, entry: c.entry, folder: c.folder, inPlace: c.inPlace) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        completionHandler(nil)
        showOpenPanel()
    }

    // MARK: Window

    func windowWillClose(_ notification: Notification) {
        audience?.close()
        accessing.forEach { $0.stopAccessingSecurityScopedResource() }
        accessing = []
    }

    var hasDeck: Bool { (lastLoaded["error"] == nil) && current != nil && !lastLoaded.isEmpty }
    var hasAudience: Bool { audience != nil }
    var audienceIsFullScreen: Bool { audience?.isFullScreen ?? false }

    // MARK: Helpers

    static func js(_ value: Any) -> String {
        if let s = value as? String {
            let d = try? JSONSerialization.data(withJSONObject: [s], options: [.fragmentsAllowed])
            let a = d.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
            return String(a.dropFirst().dropLast())
        }
        guard JSONSerialization.isValidJSONObject(value),
              let d = try? JSONSerialization.data(withJSONObject: value),
              let s = String(data: d, encoding: .utf8) else { return "\(value)" }
        return s
    }
}

/// Avoids the retain cycle WKUserContentController makes with its handlers.
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(ucc, didReceive: message)
    }
}

/// The web view takes file drops itself (files, folders and zips from Finder) and leaves every
/// other drag, such as reordering thumbnails, to the page.
final class PresenterWebView: WKWebView {
    var onFileDrop: ((URL) -> Void)?
    var onDragHint: ((Bool) -> Void)?

    private func fileURL(_ info: NSDraggingInfo) -> URL? {
        let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self],
                                                       options: [.urlReadingFileURLsOnly: true]) as? [URL]
        return urls?.first
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if fileURL(sender) != nil { onDragHint?(true); return .copy }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        if fileURL(sender) != nil { return .copy }
        return super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        if let sender, fileURL(sender) != nil { onDragHint?(false); return }
        super.draggingExited(sender)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        if fileURL(sender) != nil { return true }
        return super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        if let url = fileURL(sender) { onDragHint?(false); onFileDrop?(url); return true }
        return super.performDragOperation(sender)
    }
}

// MARK: - Appearance

/// Light, dark or following the system. The page follows the web view's appearance through
/// `prefers-color-scheme`, so setting it here is enough.
enum Theme {
    static let key = "appearance"

    static var choice: String { UserDefaults.standard.string(forKey: key) ?? "system" }

    static func set(_ v: String) {
        UserDefaults.standard.set(["light", "dark"].contains(v) ? v : "system", forKey: key)
        NSApp.windows.forEach { apply(to: $0) }
        NSApp.mainMenu?.update()
    }

    static func apply(to window: NSWindow) {
        switch choice {
        case "light": window.appearance = NSAppearance(named: .aqua)
        case "dark": window.appearance = NSAppearance(named: .darkAqua)
        default: window.appearance = nil
        }
    }

    /// Matches the page's background, so the title bar and the page read as one surface.
    static let windowBackground = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0x11 / 255, green: 0x11 / 255, blue: 0x14 / 255, alpha: 1)
            : NSColor(srgbRed: 0xF5 / 255, green: 0xF5 / 255, blue: 0xF7 / 255, alpha: 1)
    }
}

// MARK: - Folder permissions

/// Folders the user granted access to in a sandboxed build, kept as bookmarks.
enum FolderAccess {
    private static let key = "grantedFolders"

    static func remember(_ url: URL) {
        guard let mark = try? url.bookmarkData(options: [.withSecurityScope], includingResourceValuesForKeys: nil, relativeTo: nil) else { return }
        var all = UserDefaults.standard.dictionary(forKey: key) as? [String: Data] ?? [:]
        all[url.path] = mark
        UserDefaults.standard.set(all, forKey: key)
    }

    /// Starts access to a remembered folder that holds `url`, if there is one.
    static func reopen(containing url: URL) -> URL? {
        let all = UserDefaults.standard.dictionary(forKey: key) as? [String: Data] ?? [:]
        let p = DeckServer.canonical(url).path
        for (path, mark) in all where p == path || p.hasPrefix(path + "/") {
            var stale = false
            if let u = try? URL(resolvingBookmarkData: mark, options: [.withSecurityScope], relativeTo: nil, bookmarkDataIsStale: &stale),
               u.startAccessingSecurityScopedResource() { return u }
        }
        return nil
    }
}

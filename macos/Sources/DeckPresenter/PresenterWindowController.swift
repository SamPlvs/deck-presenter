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
        /// The deck's name: the file name, or its folder's for an index.html.
        var title: String {
            let n = entry.deletingPathExtension().lastPathComponent
            return n.lowercased() == "index" ? entry.deletingLastPathComponent().lastPathComponent : n
        }
    }

    /// What the page last said about its undo history (`undoState`). Nil until the page sends one.
    /// `typing`: Edit mode is on. `field`: a form field (one in a slide, say) has keyboard focus.
    struct UndoState {
        var canUndo = false, canRedo = false, undoLabel = "", redoLabel = "", typing = false, field = false
    }
    private(set) var undoState: UndoState?
    /// Whether the deck has changes not yet written into its file (`dirty`). Nil until the page says.
    private(set) var dirty: Bool?

    var selfTest: SelfTest?
    private var ready = false
    private var queued: [() -> Void] = []
    private var activity: NSObjectProtocol?
    private var askedFolder: URL?
    private var lastLoaded: [String: Any] = [:]

    // Security-scoped access, so a sandboxed build can read what the user chose.
    /// The file, folder or zip the user opened for the deck on screen.
    private var openScopes: [URL] = []
    /// A folder opened for the picker, kept until a deck from it is chosen or the picker is closed.
    private var pendingScope: URL?
    /// Remembered folder permissions (FolderAccess), one per folder path.
    private var folderScopes: [String: URL] = [:]

    // Messages from the page carry this nonce once the page has shown it knows it (in `ready`),
    // so a deck's own scripts, which share the page's origin, cannot drive the app.
    private let nonce = UUID().uuidString
    private var nonceRequired = false

    /// The page's last report of where the talk is (`live`), kept in memory only, so a web
    /// content crash comes back on the same slide with the same timer.
    private var lastLive: [String: Any]?
    private var crashTimes: [Date] = []
    /// The page speaks the newer bridge messages (`dirty`, `live`, `undoState`).
    private var pageTracksChanges = false
    /// The user already agreed to stop presenting.
    private(set) var stopConfirmed = false

    init() {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(DeckServer.shared, forURLScheme: DeckServer.scheme)
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.preferences.isElementFullscreenEnabled = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.suppressesIncrementalRendering = false
        webView = PresenterWebView(frame: .zero, configuration: config)
        #if DEBUG
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        #endif
        webView.setValue(false, forKey: "drawsBackground")
        webView.allowsMagnification = false

        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .visible
        // Below this the slide, the next-slide preview and readable notes no longer fit side by side.
        window.minSize = NSSize(width: 1024, height: 700)
        window.tabbingMode = .disallowed
        window.backgroundColor = Theme.windowBackground
        window.isReleasedWhenClosed = false
        window.setFrameAutosaveName("PresenterWindow")
        if window.frame.origin == .zero { window.center() }
        window.contentView = webView
        window.title = "Deck Presenter"
        super.init(window: window)
        window.delegate = self

        // The nonce is handed to the presenter page only, never to a deck (the audience window
        // shares this configuration but shows the deck itself, so the path check matters).
        // The bridge object is frozen so a deck cannot wrap postMessage to read the nonce.
        let source = """
        (function () {
          if (location.protocol !== '\(DeckServer.scheme):' || location.pathname.indexOf('/app/') !== 0) return;
          try {
            var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.presenter;
            if (h) { Object.freeze(Object.getPrototypeOf(h)); Object.freeze(h); }
          } catch (e) {}
          Object.defineProperty(window, '__dpNonce', { value: '\(nonce)', configurable: true });
        })();
        """
        config.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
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
                        // A recent deck that has moved away should not stay in the list.
                        if !FileManager.default.fileExists(atPath: url.path) { Recents.remove(url.path); self.refreshRecents() }
                        self.call("Presenter.error(\(Self.js(msg)))")
                        self.selfTest?.failed(msg)
                    case .pick(let folder, let inPlace):
                        // The deck on screen keeps its access until a deck from this folder is chosen.
                        self.pendingScope.map { $0.stopAccessingSecurityScopedResource() }
                        self.pendingScope = scoped ? url : nil
                        Recents.add(url); self.refreshRecents()
                        self.picking = (folder, inPlace)
                        self.call("Presenter.showPicker(\(Self.js(folder.json)))")
                        self.selfTest?.pickerShown(folder)
                    case .deck(let root, let entry, let folder, let inPlace):
                        self.adopt(scoped ? url : nil)
                        Recents.add(url); self.refreshRecents()
                        self.present(root: root, entry: entry, folder: folder, inPlace: inPlace)
                    }
                }
            }
        }
    }

    private var picking: (DeckFolder, Bool)?

    /// Keeps a security-scoped URL open for as long as its deck is on screen.
    private func adopt(_ url: URL?) {
        openScopes.forEach { $0.stopAccessingSecurityScopedResource() }
        pendingScope.map { $0.stopAccessingSecurityScopedResource() }
        pendingScope = nil
        openScopes = url.map { [$0] } ?? []
        askedFolder = nil
    }

    func present(root: URL, entry: URL, folder: DeckFolder?, inPlace: Bool, resume: [String: Any]? = nil) {
        // Start the remembered folder permission before stopping the old one, so access never lapses.
        var scopes: [String: URL] = [:]
        if let u = FolderAccess.reopen(containing: root) { scopes[u.path] = u }
        folderScopes.values.forEach { $0.stopAccessingSecurityScopedResource() }
        folderScopes = scopes

        let token = DeckServer.shared.register(root: root)
        guard let url = DeckServer.shared.url(token: token, file: entry) else {
            call("Presenter.error(\(Self.js("“\(entry.lastPathComponent)” could not be opened.")))")
            return
        }
        if current?.entry != entry { lastLive = nil; undoState = nil; setDirty(false) }
        let c = Current(root: root, entry: entry, folder: folder, inPlace: inPlace)
        current = c
        let name = c.title
        var deck: [String: Any] = ["url": url.absoluteString, "name": entry.lastPathComponent, "title": name,
                                   "id": entry.path, "path": entry.path, "inPlace": inPlace]
        if let folder { deck["folder"] = folder.json }
        if let resume, JSONSerialization.isValidJSONObject(resume) { deck["resume"] = resume }
        window?.title = name
        window?.subtitle = folder.map { DeckLibrary.display($0.url) } ?? DeckLibrary.display(entry.deletingLastPathComponent())
        window?.representedURL = entry
        if selfTest == nil { NSDocumentController.shared.noteNewRecentDocumentURL(folder?.url ?? entry) }
        call("Presenter.loadDeck(\(Self.js(deck)))")
    }

    private func reloadCurrent(resume: [String: Any]? = nil) {
        guard let c = current else { return }
        present(root: c.root, entry: c.entry, folder: c.folder, inPlace: c.inPlace, resume: resume)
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
            if url.startAccessingSecurityScopedResource() {
                self?.folderScopes[url.path].map { $0.stopAccessingSecurityScopedResource() }
                self?.folderScopes[url.path] = url
            }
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
        if let n = body["nonce"] as? String {
            guard n == nonce else { return }
            if cmd == "ready" { nonceRequired = true }
        } else if nonceRequired {
            return
        }
        switch cmd {
        case "ready":
            ready = true
            let initial: [String: Any] = ["store": PresenterStore.all, "recent": Recents.json(), "native": true,
                                          "appearance": Theme.choice, "resolved": Theme.resolved(Theme.choice)]
            webView.evaluateJavaScript("Presenter.init(\(Self.js(initial)))")
            let q = queued; queued = []
            q.forEach { $0() }
        case "open":
            showOpenPanel()
        case "openPath":
            // Only decks the user opened before: a page message must never name an arbitrary folder.
            guard let p = body["path"] as? String else { return }
            if let url = Recents.urls().first(where: { $0.path == p }) { open(url) }
            else { refreshRecents() }     // it has gone since the list was shown
        case "openEntry":
            guard let p = body["entry"] as? String, let (folder, inPlace) = picking ?? current.flatMap({ c in c.folder.map { ($0, c.inPlace) } }),
                  let item = folder.items.first(where: { $0.url.path == p }) else { return }
            picking = (folder, inPlace)
            if let s = pendingScope {
                // The folder the picker came from now backs the deck on screen.
                openScopes.forEach { $0.stopAccessingSecurityScopedResource() }
                openScopes = [s]
                pendingScope = nil
                askedFolder = nil
            }
            present(root: folder.url, entry: item.url, folder: folder, inPlace: inPlace)
        case "pickerClosed":
            // The picker was dismissed without choosing a deck: let go of the folder it was opened for.
            pendingScope.map { $0.stopAccessingSecurityScopedResource() }
            pendingScope = nil
        case "store":
            guard let k = body["key"] as? String else { return }
            PresenterStore.set(k, body["value"] as? String)
        case "save":
            save(html: body["html"] as? String, suggested: body["name"] as? String, missed: body["missed"] as? Int ?? 0, copy: false)
        case "saveCopy":
            save(html: body["html"] as? String, suggested: body["name"] as? String, missed: body["missed"] as? Int ?? 0, copy: true)
        case "dirty":
            pageTracksChanges = true
            setDirty((body["value"] as? Bool) ?? false)
        case "live":
            pageTracksChanges = true
            var live = body
            live.removeValue(forKey: "cmd"); live.removeValue(forKey: "nonce")
            lastLive = live
        case "undoState":
            pageTracksChanges = true
            // Labels name the action, e.g. "Move Slide", for "Undo Move Slide".
            func text(_ keys: String...) -> String { keys.lazy.compactMap { body[$0] as? String }.first ?? "" }
            undoState = UndoState(canUndo: body["canUndo"] as? Bool ?? false, canRedo: body["canRedo"] as? Bool ?? false,
                                  undoLabel: text("undo", "undoLabel", "label"), redoLabel: text("redo", "redoLabel"),
                                  typing: body["typing"] as? Bool ?? false, field: body["field"] as? Bool ?? false)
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

    private func setDirty(_ v: Bool) {
        if dirty == nil && !v && !pageTracksChanges { window?.isDocumentEdited = false; return }
        dirty = v
        window?.isDocumentEdited = v
    }

    /// Whether File ▸ Save has anything to write. Pages that do not report changes can always
    /// save, and so can text being typed that the page has not counted yet.
    var canSave: Bool { hasDeck && (!pageTracksChanges || dirty == true || undoState?.typing == true) }

    /// Called by Theme when the appearance changes. The page pins its current look first, so it
    /// can crossfade, and only then does the window (and so `prefers-color-scheme`) change.
    func appearanceChanged(choice: String, resolved: String) {
        guard let window else { return }
        var applied = false
        let apply = { if !applied { applied = true; Theme.apply(to: window) } }
        guard ready else { return apply() }
        let script = "window.Presenter && Presenter.setAppearance && Presenter.setAppearance(\(Self.js(choice)), \(Self.js(resolved)))"
        webView.evaluateJavaScript(script) { _, _ in apply() }
        // A busy page must not hold the window's appearance back.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { apply() }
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
            try DeckLibrary.writeInPlace(data, to: c.entry)
        } catch {
            showError("“\(c.name)” could not be saved.", error)
            return
        }
        selfTest?.savedInPlace(c.entry.path)
        // The deck is reloaded from disk so every view shows the saved file. While handling `saved`
        // the page remembers where the talk is (slide, timer, strip scroll) and picks that up when
        // the same deck comes back.
        let o: [String: Any] = ["inPlace": true, "name": c.name, "missed": missed]
        webView.evaluateJavaScript("Presenter.saved(\(Self.js(o)))") { [weak self] _, _ in self?.reloadCurrent() }
    }

    private func showError(_ title: String, _ error: Error) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = error.localizedDescription
        if let window { alert.beginSheetModal(for: window) } else { alert.runModal() }
    }

    func refreshRecents() { call("Presenter.setRecent(\(Self.js(Recents.json())))") }

    // MARK: Help

    /// Help ▸ Keyboard Shortcuts: the page's own overlay when it has one, otherwise a sheet.
    func showHelp() {
        guard ready else { return showShortcutsSheet() }
        let script = "(document.getElementById('help') || document.getElementById('shortcuts')) ? (Presenter.command('help'), true) : false"
        webView.evaluateJavaScript(script) { [weak self] r, _ in
            if (r as? Bool) != true { self?.showShortcutsSheet() }
        }
    }

    private func showShortcutsSheet() {
        guard let window, window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = "Keyboard Shortcuts"
        alert.informativeText = """
        → , Page Down, Space    Next slide
        ← , Page Up    Previous slide
        Home / End    First / last slide
        Type a number, then Return    Go to that slide
        B or .    Black out the audience screen
        L    Pointer
        Shift-← / Shift-→    Move the slide earlier / later
        F (in the audience window)    Full screen
        Esc    Leave Edit mode, close a menu

        ⌥⌘P    Open the audience window
        ⌘E    Edit slide text
        ⇧⌘H    Hide slide
        ⌘S    Save the running order and edits into the deck
        ⌘+ / ⌘−    Larger / smaller notes
        ⌥⌘N    Show or hide the next slide
        """
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window)
    }

    // MARK: Audience window

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if url.scheme == "http" || url.scheme == "https" || url.scheme == "mailto" {
            NSWorkspace.shared.open(url)
            return nil
        }
        // Only the presenter page opens the audience window. A deck's own links and pop-ups
        // (target=_blank, a notes window) must not replace it in the middle of a talk.
        let source: WKFrameInfo? = action.sourceFrame
        guard webView === self.webView, source?.isMainFrame == true,
              source?.request.url?.scheme == DeckServer.scheme,
              source?.request.url?.path.hasPrefix("/app/") == true else { return nil }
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
        stopConfirmed = false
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

    /// The web content process stopped (out of memory, a crash). The audience window shares it, so
    /// it is gone too. Come back on the same slide with the same timer, and reopen the audience
    /// window if it was open. A deck that keeps stopping it is not reopened a third time.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let now = Date()
        crashTimes = crashTimes.filter { now.timeIntervalSince($0) < 60 } + [now]
        let wasAudience = audience != nil
        var resume = lastLive
        ready = false
        lastLoaded = [:]
        undoState = nil
        setDirty(false)
        audience?.close()
        webView.load(URLRequest(url: DeckServer.appURL("index.html")))
        guard let c = current else { return }
        if crashTimes.count >= 2 {
            crashTimes = []
            lastLive = nil
            call("Presenter.error(\(Self.js("“\(c.title)” keeps stopping the web view, so it was not reopened. Open it again to try once more.")))")
            return
        }
        if resume != nil { resume?["audience"] = wasAudience }
        present(root: c.root, entry: c.entry, folder: c.folder, inPlace: c.inPlace, resume: resume)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        completionHandler(nil)
        showOpenPanel()
    }

    // MARK: Window

    /// A reflexive ⌘W while presenting would drop the projector back to the desktop: ask first.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard hasAudience, !stopConfirmed, selfTest == nil else { return true }
        confirmStop { [weak self] stop in
            guard stop, let self else { return }
            self.audience?.close()
            self.window?.close()
        }
        return false
    }

    /// Asks “Stop presenting?” as a sheet. Keep Presenting is the default button.
    func confirmStop(_ done: @escaping (Bool) -> Void) {
        guard hasAudience, !stopConfirmed, let window else { return done(true) }
        if window.attachedSheet != nil { NSSound.beep(); window.makeKeyAndOrderFront(nil); return done(false) }
        window.makeKeyAndOrderFront(nil)
        let alert = NSAlert()
        alert.messageText = "Stop presenting?"
        alert.informativeText = "The audience window will close and the other display will show the desktop."
        alert.addButton(withTitle: "Keep Presenting")
        let stop = alert.addButton(withTitle: "Stop Presenting")
        if #available(macOS 11.0, *) { stop.hasDestructiveAction = true }
        alert.beginSheetModal(for: window) { [weak self] r in
            let yes = r == .alertSecondButtonReturn
            if yes { self?.stopConfirmed = true }
            done(yes)
        }
    }

    func windowWillClose(_ notification: Notification) {
        audience?.close()
        openScopes.forEach { $0.stopAccessingSecurityScopedResource() }
        pendingScope.map { $0.stopAccessingSecurityScopedResource() }
        folderScopes.values.forEach { $0.stopAccessingSecurityScopedResource() }
        openScopes = []; pendingScope = nil; folderScopes = [:]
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
/// other drag, such as reordering thumbnails, to the page. Files it cannot open (a PDF, an
/// image, a .pptx) are refused at the edge, so a stray drop never interrupts a talk.
final class PresenterWebView: WKWebView {
    var onFileDrop: ((URL) -> Void)?
    var onDragHint: ((Bool) -> Void)?

    private func fileURL(_ info: NSDraggingInfo) -> URL? {
        let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self],
                                                       options: [.urlReadingFileURLsOnly: true]) as? [URL]
        return urls?.first
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if let url = fileURL(sender) {
            guard DeckLibrary.canOpen(url) else { return [] }
            onDragHint?(true); return .copy
        }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        if let url = fileURL(sender) { return DeckLibrary.canOpen(url) ? .copy : [] }
        return super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        if let sender, fileURL(sender) != nil { onDragHint?(false); return }
        super.draggingExited(sender)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        if let url = fileURL(sender) { return DeckLibrary.canOpen(url) }
        return super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        if let url = fileURL(sender) {
            onDragHint?(false)
            guard DeckLibrary.canOpen(url) else { return false }
            onFileDrop?(url); return true
        }
        return super.performDragOperation(sender)
    }
}

// MARK: - Appearance

/// Light, dark or following the system. The page follows the web view's appearance through
/// `prefers-color-scheme`, and is told the choice (`Presenter.setAppearance`) so its own
/// control shows it and it can crossfade.
enum Theme {
    static let key = "appearance"

    /// Set by the self-test (`--appearance`): the appearance for this run only, never saved.
    static var override: String?

    static var choice: String { override ?? normalized(UserDefaults.standard.string(forKey: key) ?? "system") }

    static func normalized(_ v: String) -> String { ["light", "dark"].contains(v) ? v : "system" }

    /// What a choice looks like right now: "light" or "dark".
    static func resolved(_ v: String) -> String {
        switch v {
        case "light", "dark": return v
        default: return NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light"
        }
    }

    static func set(_ value: String) {
        let v = normalized(value)
        if override != nil { override = v } else { UserDefaults.standard.set(v, forKey: key) }
        let r = resolved(v)
        for w in NSApp.windows {
            if let p = w.windowController as? PresenterWindowController { p.appearanceChanged(choice: v, resolved: r) }
            else { apply(to: w) }
        }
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

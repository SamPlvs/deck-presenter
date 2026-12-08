import AppKit
import WebKit

/// The window the audience sees. With a second display it covers that display edge to edge;
/// with one display it opens as a normal window that can go full screen (F).
final class AudienceWindowController: NSWindowController, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate {
    /// The screen the presenter window was on when the audience was asked for.
    static var pendingPlacement: NSScreen?

    let webView: WKWebView
    var onClose: (() -> Void)?
    /// True while the window covers a whole display without a frame.
    private(set) var covering = false
    private var windowedFrame: NSRect?
    /// The display the window covers, by ID: NSScreen objects are replaced when displays change.
    private var coveredID: CGDirectDisplayID?
    private var closing = false
    private var screenObserver: NSObjectProtocol?

    init(configuration: WKWebViewConfiguration, near presenterScreen: NSScreen?, windowed: Bool) {
        webView = WKWebView(frame: .zero, configuration: configuration)
        #if DEBUG
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        #endif
        webView.allowsMagnification = false
        webView.setValue(false, forKey: "drawsBackground")

        let window = AudienceWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 720),
                                    styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                    backing: .buffered, defer: false)
        window.title = "Audience"
        window.backgroundColor = .black
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.collectionBehavior = [.fullScreenPrimary]
        window.contentView = webView
        window.contentAspectRatio = NSSize(width: 16, height: 9)
        Theme.apply(to: window)
        super.init(window: window)
        window.delegate = self
        webView.uiDelegate = self
        webView.navigationDelegate = self

        let home = presenterScreen ?? Self.pendingPlacement ?? NSScreen.main
        Self.pendingPlacement = nil
        if !windowed, let other = NSScreen.screens.first(where: { $0 != home }) {
            cover(other)
        } else {
            place(windowedOn: home ?? NSScreen.screens.first)
        }
        screenObserver = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                                object: nil, queue: .main) { [weak self] _ in self?.screensChanged() }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    deinit { screenObserver.map(NotificationCenter.default.removeObserver) }

    func show() {
        guard let window else { return }
        if covering { window.orderFrontRegardless() } else { window.makeKeyAndOrderFront(nil) }
    }

    // MARK: Placement

    private func place(windowedOn screen: NSScreen?) {
        guard let window else { return }
        leaveCover()
        let area = (screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var w = min(1280, area.width * 0.7), h = w * 9 / 16
        if h > area.height * 0.8 { h = area.height * 0.8; w = h * 16 / 9 }
        let f = windowedFrame ?? NSRect(x: area.midX - w / 2, y: area.midY - h / 2, width: w, height: h)
        window.setFrame(f, display: true)
    }

    /// Covers `screen` with a borderless window, above the menu bar and the Dock on that display.
    private func cover(_ screen: NSScreen) {
        guard let window else { return }
        if !covering { windowedFrame = window.frame }
        covering = true
        coveredID = Self.displayID(screen)
        window.styleMask = [.borderless]
        window.contentAspectRatio = .zero
        window.resizeIncrements = NSSize(width: 1, height: 1)
        window.level = .statusBar
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        window.hasShadow = false
        window.setFrame(screen.frame, display: true)
    }

    private func leaveCover() {
        guard let window, covering else { return }
        covering = false
        coveredID = nil
        window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        window.level = .normal
        window.collectionBehavior = [.fullScreenPrimary]
        window.hasShadow = true
        window.title = "Audience"
        window.contentAspectRatio = NSSize(width: 16, height: 9)
    }

    var isFullScreen: Bool { covering || (window?.styleMask.contains(.fullScreen) ?? false) }

    /// F on the audience screen, or Present ▸ Audience Full Screen.
    func toggleFullScreen() {
        guard let window else { return }
        if covering {
            place(windowedOn: window.screen)
            window.makeKeyAndOrderFront(nil)
            return
        }
        // On its own display the audience covers the display; sharing the presenter's display
        // it uses macOS full screen, so the presenter is one swipe away.
        let presenter = NSApp.windows.first { $0.windowController is PresenterWindowController }
        if let s = window.screen, s != presenter?.screen {
            cover(s)
            window.orderFrontRegardless()
        } else {
            window.toggleFullScreen(nil)
        }
    }

    func exitFullScreen() {
        guard let window else { return }
        if covering { place(windowedOn: window.screen); window.makeKeyAndOrderFront(nil) }
        else if window.styleMask.contains(.fullScreen) { window.toggleFullScreen(nil) }
    }

    /// Puts the audience on the presenter's display and the presenter on the audience's.
    func swap(with presenter: NSWindow) {
        guard let window, let mine = window.screen, let theirs = presenter.screen else { return }
        if mine == theirs {
            // One display: move the audience to the next display, if there is one.
            if let other = NSScreen.screens.first(where: { $0 != theirs }) { cover(other); window.orderFrontRegardless() }
            return
        }
        let pf = presenter.frame, from = theirs.visibleFrame, to = mine.visibleFrame
        let w = min(pf.width, to.width), h = min(pf.height, to.height)
        let x = to.minX + (pf.minX - from.minX) / max(from.width, 1) * to.width
        let y = to.minY + (pf.minY - from.minY) / max(from.height, 1) * to.height
        presenter.setFrame(NSRect(x: min(max(x, to.minX), to.maxX - w), y: min(max(y, to.minY), to.maxY - h), width: w, height: h),
                           display: true, animate: false)
        cover(theirs)
        window.orderFrontRegardless()
        presenter.makeKeyAndOrderFront(nil)
    }

    private static func displayID(_ screen: NSScreen?) -> CGDirectDisplayID? {
        screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
    }

    private func screensChanged() {
        // Let AppKit finish moving windows off a display that went away before looking.
        DispatchQueue.main.async { [weak self] in self?.placeAfterScreenChange() }
    }

    private func placeAfterScreenChange() {
        guard let window, !closing else { return }
        let presenter = NSApp.windows.first { $0.windowController is PresenterWindowController }
        let home = presenter?.screen ?? NSScreen.main
        if covering {
            // The covered display went away, or now mirrors the presenter's: come back as a
            // window on the presenter's display, rather than covering the presenter and the menu bar.
            let target = NSScreen.screens.first { Self.displayID($0) == coveredID }
            if let target, NSScreen.screens.count > 1, Self.displayID(target) != Self.displayID(home) {
                window.setFrame(target.frame, display: true)
            } else {
                leaveCover()
                windowedFrame = nil
                place(windowedOn: home)
                window.orderFront(nil)
                presenter?.makeKeyAndOrderFront(nil)
            }
        } else if !window.styleMask.contains(.fullScreen) {
            // A display was connected while presenting: put the audience on it.
            if let other = NSScreen.screens.first(where: { Self.displayID($0) != Self.displayID(home) }), NSScreen.screens.count > 1,
               Self.displayID(window.screen) == Self.displayID(home) {
                cover(other)
                window.orderFrontRegardless()
            }
        }
    }

    // MARK: Closing

    override func close() {
        guard !closing else { return }
        closing = true
        webView.stopLoading()
        webView.pauseAllMediaPlayback()
        super.close()
    }

    func windowWillClose(_ notification: Notification) {
        closing = true
        let done = onClose
        onClose = nil
        done?()
    }

    func webViewDidClose(_ webView: WKWebView) { close() }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        let main = action.targetFrame?.isMainFrame ?? false
        if !main || ["blob", "about", "data", DeckServer.scheme].contains(url.scheme ?? "") { return decisionHandler(.allow) }
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        return nil
    }
}

/// A borderless window still takes the keyboard, so the clicker and the arrow keys work on it.
final class AudienceWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

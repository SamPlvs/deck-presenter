import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private var presenter: PresenterWindowController?
    private var selfTest: SelfTest?

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = buildMenu()
        UserDefaults.standard.register(defaults: ["NSFullScreenMenuItemEverywhere": false])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--selftest"), i + 1 < args.count {
            let t = SelfTest(args: Array(args[(i + 1)...]))
            selfTest = t
            PresenterStore.volatile = [:]
            Recents.frozen = true
            // A test run never changes the user's saved appearance or their Backups folder.
            Theme.override = t.appearance ?? Theme.choice
            DeckLibrary.backupsOverride = FileManager.default.temporaryDirectory
                .appendingPathComponent("DeckPresenter-selftest-backups", isDirectory: true)
        }
        let p = main()
        if let t = selfTest {
            p.selfTest = t
            t.start(p)
        } else {
            for arg in args.dropFirst() where !arg.hasPrefix("-") && FileManager.default.fileExists(atPath: arg) {
                p.open(URL(fileURLWithPath: arg))
            }
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    @discardableResult
    private func main() -> PresenterWindowController {
        if let p = presenter { return p }
        let p = PresenterWindowController()
        presenter = p
        p.showWindow(nil)
        return p
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard selfTest == nil, let url = urls.first else { return }
        let p = main()
        p.window?.makeKeyAndOrderFront(nil)
        p.open(url)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    /// ⌘Q while the audience window is up would end the show without warning: ask first.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard selfTest == nil, let p = presenter, p.hasAudience, !p.stopConfirmed, let w = p.window else { return .terminateNow }
        if w.attachedSheet != nil { NSSound.beep(); return .terminateCancel }
        DispatchQueue.main.async { p.confirmStop { stop in NSApp.reply(toApplicationShouldTerminate: stop) } }
        return .terminateLater
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { main().window?.makeKeyAndOrderFront(nil) }
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: Actions

    @objc func openDocument(_ sender: Any?) { main().showOpenPanel() }
    @objc func openRecent(_ sender: NSMenuItem) {
        guard let url = sender.representedObject as? URL else { return }
        main().open(url)
    }
    @objc func clearRecents(_ sender: Any?) { Recents.clear(); presenter?.refreshRecents() }
    @objc func switchDeck(_ sender: Any?) { presenter?.command("switch") }
    @objc func saveDeck(_ sender: Any?) { presenter?.command("save") }
    @objc func saveDeckCopy(_ sender: Any?) { presenter?.command("saveCopy") }
    @objc func showBackups(_ sender: Any?) { NSWorkspace.shared.open(DeckLibrary.backupsFolder) }
    @objc func showInFinder(_ sender: Any?) {
        guard let c = presenter?.current else { return }
        NSWorkspace.shared.activateFileViewerSelecting([c.entry])
    }

    @objc func openAudience(_ sender: Any?) { presenter?.command("audience") }
    @objc func closeAudience(_ sender: Any?) { presenter?.command("closeAudience") }
    @objc func audienceFullScreen(_ sender: Any?) { presenter?.audience?.toggleFullScreen() }
    @objc func swapDisplays(_ sender: Any?) { presenter?.swapDisplays() }
    @objc func blackScreen(_ sender: Any?) { presenter?.command("black") }
    @objc func pointer(_ sender: Any?) { presenter?.command("pointer") }
    @objc func editText(_ sender: Any?) { presenter?.command("edit") }
    @objc func hideSlide(_ sender: Any?) { presenter?.command("hide") }
    @objc func nextSlide(_ sender: Any?) { presenter?.command("next") }
    @objc func previousSlide(_ sender: Any?) { presenter?.command("prev") }
    @objc func firstSlide(_ sender: Any?) { presenter?.command("first") }
    @objc func lastSlide(_ sender: Any?) { presenter?.command("last") }
    @objc func replay(_ sender: Any?) { presenter?.command("replay") }
    @objc func toggleTimer(_ sender: Any?) { presenter?.command("timer") }
    @objc func resetTimer(_ sender: Any?) { presenter?.command("resetTimer") }
    @objc func setLength(_ sender: NSMenuItem) { presenter?.command("length", sender.tag) }
    @objc func setAppearance(_ sender: NSMenuItem) { Theme.set(sender.representedObject as? String ?? "system") }
    @objc func notesBigger(_ sender: Any?) { presenter?.command("notesBigger") }
    @objc func notesSmaller(_ sender: Any?) { presenter?.command("notesSmaller") }
    @objc func resetLayout(_ sender: Any?) { presenter?.command("resetLayout") }
    @objc func toggleNext(_ sender: Any?) { presenter?.command("toggleNext") }
    @objc func showHelp(_ sender: Any?) { main().showHelp() }

    /// Edit ▸ Undo and Redo: the page's own history (moves, hides, resets) unless text is being
    /// typed (Edit mode, or a form field in a slide), when WebKit's typing undo runs as usual.
    /// Pages that do not report a history get the standard behaviour.
    @objc func undoAction(_ sender: Any?) {
        if let p = pageUndo { p.command("undo") } else { NSApp.sendAction(Selector(("undo:")), to: nil, from: sender) }
    }
    @objc func redoAction(_ sender: Any?) {
        if let p = pageUndo { p.command("redo") } else { NSApp.sendAction(Selector(("redo:")), to: nil, from: sender) }
    }

    /// The presenter, when Undo and Redo belong to its page rather than to typing.
    private var pageUndo: PresenterWindowController? {
        guard let p = presenter, let u = p.undoState, !u.typing, !u.field, NSApp.keyWindow === p.window else { return nil }
        return p
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        let p = presenter
        let deck = p?.hasDeck ?? false
        switch item.action {
        case #selector(switchDeck): return p?.current?.folder.map { $0.items.count > 1 } ?? false
        case #selector(saveDeck): return p?.canSave ?? false
        case #selector(undoAction), #selector(redoAction):
            let undo = item.action == #selector(undoAction)
            if let u = pageUndo?.undoState {
                let label = undo ? u.undoLabel : u.redoLabel
                item.title = (undo ? "Undo" : "Redo") + (label.isEmpty ? "" : " " + label)
                return undo ? u.canUndo : u.canRedo
            }
            // Typing: the window's undo manager, which WebKit fills, says what can be undone.
            let um = NSApp.keyWindow?.undoManager
            item.title = (undo ? um?.undoMenuItemTitle : um?.redoMenuItemTitle) ?? (undo ? "Undo" : "Redo")
            return (undo ? um?.canUndo : um?.canRedo) ?? false
        case #selector(saveDeckCopy), #selector(showInFinder), #selector(editText), #selector(hideSlide),
             #selector(nextSlide), #selector(previousSlide), #selector(firstSlide), #selector(lastSlide), #selector(replay),
             #selector(pointer):
            return deck
        case #selector(openAudience): return deck
        case #selector(closeAudience), #selector(blackScreen): return p?.hasAudience ?? false
        case #selector(audienceFullScreen):
            item.state = (p?.audienceIsFullScreen ?? false) ? .on : .off
            return p?.hasAudience ?? false
        case #selector(swapDisplays): return (p?.hasAudience ?? false) && NSScreen.screens.count > 1
        case #selector(setAppearance):
            item.state = (item.representedObject as? String) == Theme.choice ? .on : .off
            return true
        default: return true
        }
    }

    // MARK: Menu

    private func buildMenu() -> NSMenu {
        let bar = NSMenu()
        let name = "Deck Presenter"

        let app = submenu(bar, name)
        app.addItem(withTitle: "About \(name)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        let services = NSMenu()
        app.addItem(withTitle: "Services", action: nil, keyEquivalent: "").submenu = services
        NSApp.servicesMenu = services
        app.addItem(.separator())
        app.addItem(withTitle: "Hide \(name)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        item(app, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
        app.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit \(name)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = submenu(bar, "File")
        item(file, "Open…", #selector(openDocument(_:)), "o")
        let recent = NSMenu(title: "Open Recent")
        recent.delegate = RecentMenu.shared
        file.addItem(withTitle: "Open Recent", action: nil, keyEquivalent: "").submenu = recent
        item(file, "Switch Deck…", #selector(switchDeck(_:)), "o", [.command, .shift])
        file.addItem(.separator())
        item(file, "Close Window", #selector(NSWindow.performClose(_:)), "w")
        item(file, "Save", #selector(saveDeck(_:)), "s")
        item(file, "Save a Copy…", #selector(saveDeckCopy(_:)), "s", [.command, .shift])
        file.addItem(.separator())
        item(file, "Show Deck in Finder", #selector(showInFinder(_:)), "r", [.command, .shift])
        item(file, "Show Backups", #selector(showBackups(_:)), "")

        let edit = submenu(bar, "Edit")
        item(edit, "Undo", #selector(undoAction(_:)), "z")
        item(edit, "Redo", #selector(redoAction(_:)), "z", [.command, .shift])
        edit.addItem(.separator())
        item(edit, "Cut", #selector(NSText.cut(_:)), "x")
        item(edit, "Copy", #selector(NSText.copy(_:)), "c")
        item(edit, "Paste", #selector(NSText.paste(_:)), "v")
        item(edit, "Select All", #selector(NSText.selectAll(_:)), "a")
        edit.addItem(.separator())
        item(edit, "Edit Slide Text", #selector(editText(_:)), "e")
        item(edit, "Hide Slide", #selector(hideSlide(_:)), "h", [.command, .shift])

        let present = submenu(bar, "Present")
        item(present, "Open Audience Window", #selector(openAudience(_:)), "p", [.command, .option])
        item(present, "Close Audience Window", #selector(closeAudience(_:)), "")
        item(present, "Audience Full Screen", #selector(audienceFullScreen(_:)), "f", [.command, .option])
        item(present, "Swap Displays", #selector(swapDisplays(_:)), "")
        present.addItem(.separator())
        item(present, "Next Slide", #selector(nextSlide(_:)), String(Character(UnicodeScalar(NSRightArrowFunctionKey)!)), [.command])
        item(present, "Previous Slide", #selector(previousSlide(_:)), String(Character(UnicodeScalar(NSLeftArrowFunctionKey)!)), [.command])
        item(present, "First Slide", #selector(firstSlide(_:)), String(Character(UnicodeScalar(NSUpArrowFunctionKey)!)), [.command])
        item(present, "Last Slide", #selector(lastSlide(_:)), String(Character(UnicodeScalar(NSDownArrowFunctionKey)!)), [.command])
        item(present, "Replay Animation", #selector(replay(_:)), "")
        present.addItem(.separator())
        item(present, "Black Screen", #selector(blackScreen(_:)), "b", [.command, .option])
        item(present, "Pointer", #selector(pointer(_:)), "l", [.command, .option])
        present.addItem(.separator())
        item(present, "Start or Pause Timer", #selector(toggleTimer(_:)), "t", [.command, .option])
        item(present, "Reset Timer", #selector(resetTimer(_:)), "")
        let length = NSMenu(title: "Talk Length")
        for m in [0, 5, 10, 15, 20, 30, 45, 60] {
            let it = length.addItem(withTitle: m == 0 ? "No Limit" : "\(m) Minutes", action: #selector(setLength(_:)), keyEquivalent: "")
            it.tag = m
        }
        present.addItem(withTitle: "Talk Length", action: nil, keyEquivalent: "").submenu = length

        let view = submenu(bar, "View")
        let look = NSMenu(title: "Appearance")
        for (t, v) in [("System", "system"), ("Light", "light"), ("Dark", "dark")] {
            let it = look.addItem(withTitle: t, action: #selector(setAppearance(_:)), keyEquivalent: "")
            it.representedObject = v
        }
        view.addItem(withTitle: "Appearance", action: nil, keyEquivalent: "").submenu = look
        view.addItem(.separator())
        item(view, "Larger Notes", #selector(notesBigger(_:)), "+")
        // ⌘+ needs Shift on most keyboards; this hidden twin makes plain ⌘= work too.
        let bigger = item(view, "Larger Notes", #selector(notesBigger(_:)), "=")
        bigger.isHidden = true
        bigger.allowsKeyEquivalentWhenHidden = true
        item(view, "Smaller Notes", #selector(notesSmaller(_:)), "-")
        item(view, "Show or Hide Next Slide", #selector(toggleNext(_:)), "n", [.command, .option])
        item(view, "Reset Layout", #selector(resetLayout(_:)), "0")
        view.addItem(.separator())
        item(view, "Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])

        let window = submenu(bar, "Window")
        item(window, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        item(window, "Zoom", #selector(NSWindow.performZoom(_:)), "")
        NSApp.windowsMenu = window

        let help = submenu(bar, "Help")
        item(help, "Keyboard Shortcuts", #selector(showHelp(_:)), "/")
        NSApp.helpMenu = help
        return bar
    }

    private func submenu(_ bar: NSMenu, _ title: String) -> NSMenu {
        let m = NSMenu(title: title)
        bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = m
        return m
    }

    @discardableResult
    private func item(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String,
                      _ mods: NSEvent.ModifierFlags = [.command]) -> NSMenuItem {
        let it = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
        it.keyEquivalentModifierMask = mods
        return it
    }
}

/// File ▸ Open Recent, rebuilt each time it opens.
final class RecentMenu: NSObject, NSMenuDelegate {
    static let shared = RecentMenu()

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let urls = Recents.urls()
        for u in urls {
            let it = menu.addItem(withTitle: FileManager.default.displayName(atPath: u.path),
                                  action: #selector(AppDelegate.openRecent(_:)), keyEquivalent: "")
            it.representedObject = u
            it.toolTip = u.path
            let icon = NSWorkspace.shared.icon(forFile: u.path)
            icon.size = NSSize(width: 16, height: 16)
            it.image = icon
        }
        if !urls.isEmpty { menu.addItem(.separator()) }
        let clear = menu.addItem(withTitle: "Clear Menu", action: urls.isEmpty ? nil : #selector(AppDelegate.clearRecents(_:)), keyEquivalent: "")
        clear.isEnabled = !urls.isEmpty
    }
}

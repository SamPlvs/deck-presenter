import AppKit
import WebKit

/// `DeckPresenter --selftest <file|folder|zip> [options]` opens a deck the way a user would,
/// opens the audience window, steps through slides, and prints what every view shows as JSON.
/// Exits 0 when the deck loaded and every step landed where expected.
///
///     --entry <path>      the deck to choose when the folder shows the picker
///     --steps <n>         slides to step forward after the audience opens (default 3)
///     --snap <dir>        write PNGs of the presenter and audience windows there
///     --save-to <file>    write what Save would write to this file instead of the deck
///     --save-in-place     save into the deck file itself, then check it reloads where it was
///                         (only for decks under /tmp or the temporary folder; backups go to a
///                         temporary folder, never the user's Backups)
///     --move <a>,<b>      before saving, drag the slide at place a to place b (counting from 0)
///     --edit <text>       before saving, change the first text on slide 1 and its notes to <text>
///     --no-audience       skip the audience window
///     --appearance <a>    light, dark or system, for this run only (the user's choice is kept)
///     --switch-appearance <a>  after the first snapshot, switch the appearance as View ▸
///                         Appearance does (for this run only) and snapshot again
///     --eval <js>         run this in the presenter page at the end and report the result
///     --crash             (debug builds) after the steps, stop the web content process and
///                         check the presenter comes back on the same slide. Given twice, stop
///                         it again and check the deck is not reopened a third time
///     --size <w>x<h>      the presenter window's size (default 1440x900; the app's minimum
///                         size does not apply, so smaller windows can be checked too)
///     --timeout <s>       give up after this many seconds (default 90)
final class SelfTest {
    private let target: String
    private var entry: String?
    private var steps = 3
    private var snapDir: URL?
    private var audience = true
    private var timeout: TimeInterval = 90
    private var size = NSSize(width: 1440, height: 900)
    private(set) var saveTarget: String?
    private var editText: String?
    private var moveSpec: String?
    private var saveInPlace = false
    private var evalScript: String?
    private var switchAppearance: String?
    private var crashes = 0
    /// The appearance asked for with --appearance, if any.
    private(set) var appearance: String?
    private weak var presenter: PresenterWindowController?
    private var report: [String: Any] = [:]
    private var problems: [String] = []
    private var finished = false
    private var waitingAudience: (() -> Void)?
    private var waitingSave: (() -> Void)?
    private var waitingReload: (() -> Void)?

    init(args: [String]) {
        target = args.first ?? ""
        var i = 1
        func value() -> String? { i += 1; return i < args.count ? args[i] : nil }
        while i < args.count {
            switch args[i] {
            case "--entry": entry = value()
            case "--steps": steps = Int(value() ?? "") ?? steps
            case "--snap": snapDir = value().map { URL(fileURLWithPath: $0, isDirectory: true) }
            case "--save-to": saveTarget = value()
            case "--edit": editText = value()
            case "--move": moveSpec = value()
            case "--no-audience": audience = false
            case "--save-in-place": saveInPlace = true
            case "--eval": evalScript = value()
            case "--crash": crashes += 1
            case "--switch-appearance": switchAppearance = value()?.lowercased()
            case "--appearance":
                let v = value()?.lowercased() ?? ""
                appearance = ["light", "dark", "system"].contains(v) ? v : nil
            case "--timeout": timeout = TimeInterval(value() ?? "") ?? timeout
            case "--size":
                let wh = (value() ?? "").lowercased().split(separator: "x").compactMap { Double($0) }
                if wh.count == 2, wh[0] >= 320, wh[1] >= 240 { size = NSSize(width: wh[0], height: wh[1]) }
            default: break
            }
            i += 1
        }
    }

    func start(_ p: PresenterWindowController) {
        presenter = p
        report["target"] = target
        report["appearance"] = Theme.choice
        if let snapDir { try? FileManager.default.createDirectory(at: snapDir, withIntermediateDirectories: true) }
        p.window?.setFrame(NSRect(x: 40, y: 40, width: size.width, height: size.height), display: true)
        if let v = p.window?.contentView?.bounds.size { report["contentSize"] = "\(Int(v.width))x\(Int(v.height))" }
        p.open(URL(fileURLWithPath: target))
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in self?.fail("timed out") }
    }

    // MARK: Events from the presenter

    func pickerShown(_ folder: DeckFolder) {
        report["picker"] = folder.items.map { ["name": $0.name, "rel": $0.rel, "kind": $0.kind.rawValue, "size": $0.size] }
        let pick = entry.flatMap { e in folder.items.first { $0.url.path == e || $0.url.lastPathComponent == e || $0.name == e } }
            ?? folder.items.first { $0.kind != .html } ?? folder.items.first
        guard let pick else { return fail("the picker was empty") }
        report["picked"] = pick.url.lastPathComponent
        // The picker animates in (about 320 ms): snapshot it once it has settled.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            self?.snap("picker") { [weak self] in
                self?.presenter?.present(root: folder.url, entry: pick.url, folder: folder, inPlace: true)
            }
        }
    }

    func loaded(_ body: [String: Any]) {
        guard report["loaded"] == nil else { waitingReload?(); waitingReload = nil; return }
        report["loaded"] = body
        if body["error"] != nil { return fail("the deck did not load") }
        Task { @MainActor in await self.run() }
    }

    func audienceReady() { waitingAudience?(); waitingAudience = nil }
    func savedCopy(_ path: String) { report["savedTo"] = path; waitingSave?(); waitingSave = nil }
    func savedInPlace(_ path: String) { report["savedInPlace"] = path }
    func failed(_ msg: String) { fail(msg) }

    // MARK: Script

    @MainActor private func run() async {
        guard let p = presenter else { return }
        await pause(2.5)
        let first = await state()
        report["initial"] = first
        report["windowAppearance"] = p.window?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light"
        check(first, "initial")
        await snapAsync("1-presenter")
        if let v = switchAppearance {
            Theme.set(v)
            await pause(1.0)
            let look = try? await p.webView.evaluateJavaScript(
                "JSON.stringify({ theme: document.documentElement.dataset.theme || null, dark: matchMedia('(prefers-color-scheme: dark)').matches })") as? String
            report["switched"] = ["choice": Theme.choice,
                                  "window": p.window?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light",
                                  "page": look ?? "none"]
            await snapAsync("1c-presenter-switched")
        }

        if (first["mode"] as? String) == "stage" {
            if let t = editText {
                let r = try? await p.webView.evaluateJavaScript("JSON.stringify(Presenter.debugEdit(\(PresenterWindowController.js(t)), \(PresenterWindowController.js(t + " (notes)"))))") as? String
                report["edit"] = r ?? "failed"
                await pause(0.5)
            }
            if let m = moveSpec {
                let ab = m.split(separator: ",").compactMap { Int($0) }
                if ab.count == 2 {
                    let r = try? await p.webView.evaluateJavaScript("JSON.stringify(Presenter.debugMove(\(ab[0]), \(ab[1])))") as? String
                    report["move"] = r ?? "failed"
                    await pause(0.8)
                    report["afterMove"] = await state()["order"]
                }
            }
            if editText != nil || moveSpec != nil { report["documentEdited"] = p.window?.isDocumentEdited ?? false }
            if (first["canSave"] as? Bool) == true, saveTarget != nil {
                let saved: Void? = await withCheckedContinuation { c in
                    waitingSave = { c.resume(returning: ()) }
                    p.command("saveCopy")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.waitingSave?(); self?.waitingSave = nil }
                }
                _ = saved
            }
            if saveInPlace, saveTarget == nil { await saveIntoDeck(p) }
        }

        if audience {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                waitingAudience = { c.resume() }
                p.command("audience")
                DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
                    if self?.waitingAudience != nil { self?.problems.append("the audience window never became ready") }
                    self?.waitingAudience?(); self?.waitingAudience = nil
                }
            }
            await pause(2.5)
            let a = await state()
            report["audience"] = a
            check(a, "audience")
            await snapAsync("2-presenter-with-audience")
            await snapAudience("2-audience")
        }

        var walked: [[String: Any]] = []
        for k in 0..<steps {
            p.command("next")
            await pause(1.6)
            let s = await state()
            walked.append(s)
            check(s, "step \(k + 1)")
            if k == steps - 1 { await snapAsync("3-presenter-step\(k + 1)"); await snapAudience("3-audience-step\(k + 1)") }
        }
        report["steps"] = walked
        #if DEBUG
        if crashes > 0 { await crashAndRecover(p) }
        if crashes > 1 { await crashAgain(p) }
        #endif
        if let js = evalScript {
            let r = try? await p.webView.evaluateJavaScript("(function(){ try { return String(\(js)); } catch (e) { return 'error: ' + e.message; } })()")
            report["eval"] = (r as? String) ?? "no result"
        }
        finish()
    }

    #if DEBUG
    /// Stops the web content process, as a crash would, and records where the presenter came back.
    @MainActor private func crashAndRecover(_ p: PresenterWindowController) async {
        await pause(1.5)        // the page reports where the talk is about once a second
        let before = await state()
        let hadAudience = p.hasAudience
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            waitingReload = { c.resume() }
            killWebContent(p)
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
                if self?.waitingReload != nil { self?.problems.append("the presenter did not come back after the web content process stopped") }
                self?.waitingReload?(); self?.waitingReload = nil
            }
        }
        await pause(4.0)
        let after = await state()
        check(after, "after crash")
        report["afterCrash"] = [
            "positionBefore": before["position"] ?? NSNull(), "positionAfter": after["position"] ?? NSNull(),
            "audienceBefore": hadAudience, "audienceAfter": p.hasAudience, "pageAudienceAfter": after["audience"] ?? NSNull(),
        ]
        await snapAsync("4-presenter-after-crash")
    }

    /// A second stop within a minute: the deck must not be reopened, and the page says why.
    @MainActor private func crashAgain(_ p: PresenterWindowController) async {
        await pause(1.0)
        killWebContent(p)
        await pause(6.0)
        let s = await state()
        report["afterSecondCrash"] = ["loaded": s["loaded"] ?? NSNull(), "error": s["error"] ?? NSNull(), "audience": p.hasAudience]
        if (s["loaded"] as? Bool) == true { problems.append("the deck was reopened after stopping the web view twice") }
        await snapAsync("5-presenter-after-second-crash")
    }

    /// As a crash: killed from outside, so WebKit reports it to the navigation delegate.
    @MainActor private func killWebContent(_ p: PresenterWindowController) {
        if let pid = (p.webView.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value, pid > 0 {
            kill(pid, SIGKILL)
        } else {
            problems.append("could not find the web content process")
        }
    }
    #endif

    /// Saves into the deck file, waits for the reload, and records where the presenter came back.
    @MainActor private func saveIntoDeck(_ p: PresenterWindowController) async {
        let path = DeckServer.canonical(URL(fileURLWithPath: target)).path
        let temp = [NSTemporaryDirectory(), "/tmp/", "/private/tmp/"].map { DeckServer.canonical(URL(fileURLWithPath: $0)).path + "/" }
        guard temp.contains(where: { path.hasPrefix($0) }) else {
            problems.append("--save-in-place only runs on decks under /tmp or the temporary folder")
            return
        }
        p.command("next")
        await pause(1.0)
        let before = await state()
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            waitingReload = { c.resume() }
            p.command("save")
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
                if self?.waitingReload != nil { self?.problems.append("the deck did not reload after saving in place") }
                self?.waitingReload?(); self?.waitingReload = nil
            }
        }
        await pause(2.5)
        let after = await state()
        check(after, "after save")
        report["afterSave"] = [
            "savedInPlace": report["savedInPlace"] != nil,
            "positionBefore": before["position"] ?? NSNull(), "positionAfter": after["position"] ?? NSNull(),
            "orderAfter": after["order"] ?? NSNull(),
            "documentEdited": p.window?.isDocumentEdited ?? false,
            "backups": (try? FileManager.default.contentsOfDirectory(atPath: DeckLibrary.backupsFolder.path))?.count ?? 0,
        ]
        await snapAsync("1b-presenter-after-save")
    }

    @MainActor private func state() async -> [String: Any] {
        guard let wv = presenter?.webView else { return [:] }
        let json = try? await wv.evaluateJavaScript("JSON.stringify(Presenter.debugState())") as? String
        guard let data = json?.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return ["error": "no state"] }
        return obj
    }

    /// Records anything a user would notice: images that failed, media errors, windows out of step.
    private func check(_ s: [String: Any], _ when: String) {
        if let e = s["error"] as? String, !e.isEmpty { problems.append("\(when): \(e)") }
        guard (s["mode"] as? String) == "stage" else { return }
        let deckIndex = s["deckIndex"] as? Int
        if let c = s["curIndex"] as? Int, c != deckIndex { problems.append("\(when): current view shows \(c), expected \(deckIndex ?? -1)") }
        if (s["audience"] as? Bool) == true, let a = s["audienceIndex"] as? Int, a != deckIndex {
            problems.append("\(when): audience shows \(a), expected \(deckIndex ?? -1)")
        }
        for key in ["curImages", "audImages", "thumbImages"] {
            let bad = (s[key] as? [[String: Any]] ?? []).filter { ($0["ok"] as? Bool) == false }
            if !bad.isEmpty { problems.append("\(when): \(bad.count) \(key) did not load: \(bad.prefix(3).compactMap { $0["src"] as? String })") }
        }
        // Images still broken after the page's retries (data: URIs included).
        for key in ["curBroken", "audBroken"] {
            if let n = s[key] as? Int, n > 0 { problems.append("\(when): \(n) image(s) broken in \(key == "curBroken" ? "the current view" : "the audience window")") }
        }
        if let layout = s["layout"] as? [String: Any], let lp = layout["problems"] as? [String], !lp.isEmpty {
            problems.append("\(when): layout: \(lp.joined(separator: "; "))")
        }
        for key in ["curMedia", "audMedia"] {
            let bad = (s[key] as? [[String: Any]] ?? []).filter { ($0["err"] as? Int ?? 0) != 0 }
            if !bad.isEmpty { problems.append("\(when): media error in \(key): \(bad.compactMap { $0["src"] as? String })") }
        }
    }

    // MARK: Snapshots

    private func snap(_ name: String, then: @escaping () -> Void) {
        guard let dir = snapDir, let wv = presenter?.webView else { return then() }
        wv.takeSnapshot(with: nil) { img, _ in
            img.map { Self.write($0, to: dir.appendingPathComponent("\(name).png")) }
            then()
        }
    }

    @MainActor private func snapAsync(_ name: String) async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in snap(name) { c.resume() } }
    }

    @MainActor private func snapAudience(_ name: String) async {
        guard let dir = snapDir, let wv = presenter?.audience?.webView else { return }
        let img = try? await wv.takeSnapshot(configuration: nil)
        img.map { Self.write($0, to: dir.appendingPathComponent("\(name).png")) }
    }

    private static func write(_ image: NSImage, to url: URL) {
        guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return }
        try? png.write(to: url)
    }

    // MARK: Ending

    private func pause(_ s: Double) async { try? await Task.sleep(nanoseconds: UInt64(s * 1_000_000_000)) }

    private func fail(_ msg: String) {
        problems.append(msg)
        finish()
    }

    private func finish() {
        guard !finished else { return }
        finished = true
        report["nativeAudience"] = presenter?.hasAudience ?? false
        report["problems"] = problems
        report["ok"] = problems.isEmpty
        if let d = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]),
           let s = String(data: d, encoding: .utf8) {
            print(s)
        }
        fflush(stdout)
        presenter?.audience?.close()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { exit(self.problems.isEmpty ? 0 : 1) }
    }
}

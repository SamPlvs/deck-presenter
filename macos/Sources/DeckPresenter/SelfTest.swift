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
///     --move <a>,<b>      before saving, drag the slide at place a to place b (counting from 0)
///     --edit <text>       before saving, change the first text on slide 1 and its notes to <text>
///     --no-audience       skip the audience window
///     --timeout <s>       give up after this many seconds (default 90)
final class SelfTest {
    private let target: String
    private var entry: String?
    private var steps = 3
    private var snapDir: URL?
    private var audience = true
    private var timeout: TimeInterval = 90
    private(set) var saveTarget: String?
    private var editText: String?
    private var moveSpec: String?
    private weak var presenter: PresenterWindowController?
    private var report: [String: Any] = [:]
    private var problems: [String] = []
    private var finished = false
    private var waitingAudience: (() -> Void)?
    private var waitingSave: (() -> Void)?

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
            case "--timeout": timeout = TimeInterval(value() ?? "") ?? timeout
            default: break
            }
            i += 1
        }
    }

    func start(_ p: PresenterWindowController) {
        presenter = p
        report["target"] = target
        if let snapDir { try? FileManager.default.createDirectory(at: snapDir, withIntermediateDirectories: true) }
        p.window?.setFrame(NSRect(x: 40, y: 40, width: 1440, height: 900), display: true)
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
        snap("picker") { [weak self] in
            self?.presenter?.present(root: folder.url, entry: pick.url, folder: folder, inPlace: true)
        }
    }

    func loaded(_ body: [String: Any]) {
        guard report["loaded"] == nil else { return }
        report["loaded"] = body
        if body["error"] != nil { return fail("the deck did not load") }
        Task { @MainActor in await self.run() }
    }

    func audienceReady() { waitingAudience?(); waitingAudience = nil }
    func savedCopy(_ path: String) { report["savedTo"] = path; waitingSave?(); waitingSave = nil }
    func failed(_ msg: String) { fail(msg) }

    // MARK: Script

    @MainActor private func run() async {
        guard let p = presenter else { return }
        await pause(2.5)
        let first = await state()
        report["initial"] = first
        check(first, "initial")
        await snapAsync("1-presenter")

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
            if (first["canSave"] as? Bool) == true, saveTarget != nil {
                let saved: Void? = await withCheckedContinuation { c in
                    waitingSave = { c.resume(returning: ()) }
                    p.command("saveCopy")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.waitingSave?(); self?.waitingSave = nil }
                }
                _ = saved
            }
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
        finish()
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

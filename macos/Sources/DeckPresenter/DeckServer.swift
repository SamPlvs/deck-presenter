import Foundation
import UniformTypeIdentifiers
import WebKit

/// Serves the presenter and the decks it opens under one custom URL scheme:
///
///     deckpresenter://local/app/<path>            the presenter (web/ in the app bundle)
///     deckpresenter://local/deck/<token>/<path>   a deck's folder, one token per opened deck
///
/// Everything shares one origin, so the presenter can drive the deck in every window, and a
/// deck exported as a folder keeps its relative images and videos. Byte ranges are honoured so
/// video can stream and seek. Paths never leave the folder they were registered under.
final class DeckServer: NSObject, WKURLSchemeHandler {
    static let scheme = "deckpresenter"
    static let host = "local"
    static let shared = DeckServer()

    /// Called on the main thread when a file inside a deck's folder exists but cannot be read
    /// (for example, a sandboxed build that has access to the deck file but not its folder).
    var onDenied: ((URL) -> Void)?

    let appRoot: URL
    private var roots: [String: URL] = [:]
    private var live = Set<ObjectIdentifier>()
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "deck-presenter.server", qos: .userInitiated, attributes: .concurrent)

    override init() {
        if let dev = ProcessInfo.processInfo.environment["DECK_PRESENTER_WEB"], !dev.isEmpty {
            appRoot = URL(fileURLWithPath: dev, isDirectory: true)
        } else {
            appRoot = (Bundle.main.resourceURL ?? URL(fileURLWithPath: ".")).appendingPathComponent("web", isDirectory: true)
        }
        super.init()
    }

    static func appURL(_ path: String) -> URL {
        URL(string: "\(scheme)://\(host)/app/\(path)")!
    }

    /// Makes a folder servable and returns the token its URLs carry.
    func register(root: URL) -> String {
        let token = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12)).lowercased()
        lock.lock(); roots[token] = Self.canonical(root); lock.unlock()
        return token
    }

    /// The URL of `file` inside a registered folder.
    func url(token: String, file: URL) -> URL? {
        lock.lock(); let root = roots[token]; lock.unlock()
        guard let root else { return nil }
        let r = root.path, f = Self.canonical(file).path
        guard f.hasPrefix(r + "/") else { return nil }
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#;"))
        let rel = f.dropFirst(r.count + 1).split(separator: "/")
            .map { $0.addingPercentEncoding(withAllowedCharacters: allowed) ?? String($0) }
            .joined(separator: "/")
        return URL(string: "\(Self.scheme)://\(Self.host)/deck/\(token)/\(rel)")
    }

    static func canonical(_ url: URL) -> URL { url.standardizedFileURL.resolvingSymlinksInPath() }

    // MARK: WKURLSchemeHandler

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        lock.lock(); live.insert(id); lock.unlock()
        guard let url = task.request.url else { return respond(task, status: 400) }
        let parts = url.path(percentEncoded: false).split(separator: "/").map(String.init)
        var base: URL?
        var rel: ArraySlice<String> = []
        var isDeck = false
        if parts.first == "app" {
            base = appRoot; rel = parts.dropFirst()
        } else if parts.first == "deck", parts.count >= 2 {
            lock.lock(); base = roots[parts[1]]; lock.unlock()
            rel = parts.dropFirst(2); isDeck = true
        }
        guard let base else { return respond(task, status: 404) }
        var file = Self.canonical(base)
        for p in rel where p != "." && p != ".." { file.appendPathComponent(p) }
        file = Self.canonical(file)
        let root = Self.canonical(base).path
        guard file.path == root || file.path.hasPrefix(root + "/") else { return respond(task, status: 403) }
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: file.path, isDirectory: &isDir), isDir.boolValue {
            file.appendPathComponent("index.html")
        }
        serve(file, task: task, isDeck: isDeck)
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        lock.lock(); live.remove(ObjectIdentifier(task)); lock.unlock()
    }

    // MARK: Serving

    private func serve(_ file: URL, task: WKURLSchemeTask, isDeck: Bool) {
        let id = ObjectIdentifier(task)
        let request = task.request
        queue.async { [weak self] in
            guard let self else { return }
            let handle: FileHandle
            do {
                handle = try FileHandle(forReadingFrom: file)
            } catch {
                let exists = FileManager.default.fileExists(atPath: file.path)
                if exists && isDeck { DispatchQueue.main.async { self.onDenied?(file) } }
                self.respond(task, status: exists ? 403 : 404)
                return
            }
            defer { try? handle.close() }
            let size = (try? handle.seekToEnd()) ?? 0
            var start: UInt64 = 0, end: UInt64 = size > 0 ? size - 1 : 0, status = 200
            if size > 0, let header = request.value(forHTTPHeaderField: "Range"),
               let range = Self.parseRange(header, size: size) {
                (start, end) = range; status = 206
            }
            let length: UInt64 = size == 0 ? 0 : end - start + 1
            var headers = [
                "Content-Type": Self.mimeType(for: file),
                "Content-Length": String(length),
                "Accept-Ranges": "bytes",
                "Cache-Control": "no-cache",
            ]
            if status == 206 { headers["Content-Range"] = "bytes \(start)-\(end)/\(size)" }
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
            guard self.onMain(id, { task.didReceive(response) }) else { return }
            try? handle.seek(toOffset: start)
            var remaining = length
            while remaining > 0 {
                guard let data = try? handle.read(upToCount: Int(min(remaining, 1 << 20))), !data.isEmpty else { break }
                remaining -= UInt64(data.count)
                guard self.onMain(id, { task.didReceive(data) }) else { return }
            }
            _ = self.onMain(id, { task.didFinish() })
            self.lock.lock(); self.live.remove(id); self.lock.unlock()
        }
    }

    private func respond(_ task: WKURLSchemeTask, status: Int) {
        let id = ObjectIdentifier(task)
        let response = HTTPURLResponse(url: task.request.url ?? URL(string: "\(Self.scheme)://\(Self.host)/")!,
                                       statusCode: status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "text/plain", "Content-Length": "0"])!
        _ = onMain(id) { task.didReceive(response); task.didFinish() }
        lock.lock(); live.remove(id); lock.unlock()
    }

    /// Runs a task callback on the main thread unless WebKit has already stopped the task.
    /// Waiting for it keeps file reads in step with delivery.
    private func onMain(_ id: ObjectIdentifier, _ body: @escaping () -> Void) -> Bool {
        let run = { () -> Bool in
            self.lock.lock(); let alive = self.live.contains(id); self.lock.unlock()
            if alive { body() }
            return alive
        }
        if Thread.isMainThread { return run() }
        var alive = false
        DispatchQueue.main.sync { alive = run() }
        return alive
    }

    static func parseRange(_ header: String, size: UInt64) -> (UInt64, UInt64)? {
        guard header.lowercased().hasPrefix("bytes="),
              let spec = header.dropFirst(6).split(separator: ",").first else { return nil }
        let p = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        guard p.count == 2 else { return nil }
        if p[0].isEmpty {
            guard let n = UInt64(p[1]), n > 0 else { return nil }
            return (size > n ? size - n : 0, size - 1)
        }
        guard let s = UInt64(p[0]), s < size else { return nil }
        let e = p[1].isEmpty ? size - 1 : min(UInt64(p[1]) ?? size - 1, size - 1)
        return e >= s ? (s, e) : nil
    }

    private static let types: [String: String] = [
        "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8", "css": "text/css; charset=utf-8",
        "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8", "json": "application/json; charset=utf-8",
        "txt": "text/plain; charset=utf-8", "csv": "text/csv; charset=utf-8", "vtt": "text/vtt; charset=utf-8", "xml": "application/xml",
        "svg": "image/svg+xml", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
        "webp": "image/webp", "avif": "image/avif", "heic": "image/heic", "ico": "image/x-icon", "bmp": "image/bmp",
        "mp4": "video/mp4", "m4v": "video/x-m4v", "mov": "video/quicktime", "webm": "video/webm", "ogv": "video/ogg",
        "mp3": "audio/mpeg", "m4a": "audio/mp4", "aac": "audio/aac", "wav": "audio/wav", "ogg": "audio/ogg", "oga": "audio/ogg",
        "woff": "font/woff", "woff2": "font/woff2", "ttf": "font/ttf", "otf": "font/otf",
        "pdf": "application/pdf", "wasm": "application/wasm",
    ]

    static func mimeType(for url: URL) -> String {
        let ext = url.pathExtension.lowercased()
        if let t = types[ext] { return t }
        return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
    }
}

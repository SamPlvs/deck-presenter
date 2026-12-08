import AppKit
import Foundation

/// One HTML file found in a folder.
struct DeckEntry {
    enum Kind: String { case deck, embedded, presenter, html }
    let url: URL
    let name: String
    let rel: String
    let size: Int
    let kind: Kind

    var json: [String: Any] { ["path": url.path, "name": name, "rel": rel, "size": size, "kind": kind.rawValue] }
}

/// A folder of decks the presenter can switch between.
struct DeckFolder {
    let url: URL
    let items: [DeckEntry]

    var json: [String: Any] {
        ["folder": url.lastPathComponent, "display": DeckLibrary.display(url), "path": url.path, "items": items.map(\.json)]
    }
}

/// What opening a file, folder or zip leads to.
enum OpenTarget {
    /// Present `entry`, serving files from `root`. `inPlace` is false when the deck lives in a
    /// temporary copy (an unpacked zip), where saving back would be lost.
    case deck(root: URL, entry: URL, folder: DeckFolder?, inPlace: Bool)
    /// A folder holding several decks: let the user choose.
    case pick(DeckFolder, inPlace: Bool)
    case failure(String)
}

enum DeckLibrary {
    static let htmlExtensions: Set<String> = ["html", "htm"]

    // MARK: Opening

    /// Whether a dropped file is something `resolve` can open: an HTML file, a zip or a folder.
    /// Checked while dragging, so a PDF or an image is refused before it is dropped.
    static func canOpen(_ url: URL) -> Bool {
        guard url.isFileURL else { return false }
        let ext = url.pathExtension.lowercased()
        if htmlExtensions.contains(ext) || ext == "zip" { return true }
        let v = try? url.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
        return v?.isDirectory == true && v?.isPackage != true
    }

    static func resolve(_ url: URL) -> OpenTarget {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else {
            return .failure("“\(url.lastPathComponent)” could not be found.")
        }
        if isDir.boolValue { return resolveFolder(url, inPlace: true) }
        let ext = url.pathExtension.lowercased()
        if htmlExtensions.contains(ext) {
            return .deck(root: url.deletingLastPathComponent(), entry: url, folder: nil, inPlace: true)
        }
        if ext == "zip" {
            do { return resolveFolder(try unzip(url), inPlace: false) } catch {
                return .failure("“\(url.lastPathComponent)” could not be unpacked.")
            }
        }
        return .failure("Deck Presenter opens HTML decks: an .html file, a folder exported with its media, or a .zip export.")
    }

    static func resolveFolder(_ folder: URL, inPlace: Bool) -> OpenTarget {
        let items = scan(folder)
        guard !items.isEmpty else { return .failure("No HTML decks were found in “\(folder.lastPathComponent)”.") }
        let info = DeckFolder(url: folder, items: items)
        let decks = items.filter { $0.kind != .html }
        // A folder exported for one deck opens straight away.
        if let index = items.first(where: { $0.rel.isEmpty && ["index.html", "index.htm"].contains($0.url.lastPathComponent.lowercased()) && $0.kind != .html }) {
            return .deck(root: folder, entry: index.url, folder: info, inPlace: inPlace)
        }
        if decks.count == 1 { return .deck(root: folder, entry: decks[0].url, folder: info, inPlace: inPlace) }
        if decks.isEmpty && items.count == 1 { return .deck(root: folder, entry: items[0].url, folder: info, inPlace: inPlace) }
        return .pick(info, inPlace: inPlace)
    }

    /// HTML files up to three folders deep, with presenter apps left out.
    static func scan(_ folder: URL, maxDepth: Int = 3) -> [DeckEntry] {
        let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey]
        guard let walker = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: keys,
                                                          options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return [] }
        let base = DeckServer.canonical(folder).path
        var out: [DeckEntry] = []
        for case let url as URL in walker {
            let values = try? url.resourceValues(forKeys: Set(keys))
            if values?.isDirectory == true {
                if walker.level >= maxDepth || ["__MACOSX", "node_modules", ".git"].contains(url.lastPathComponent) { walker.skipDescendants() }
                continue
            }
            guard htmlExtensions.contains(url.pathExtension.lowercased()) else { continue }
            let kind = classify(url)
            if kind == .presenter { continue }
            let dir = DeckServer.canonical(url.deletingLastPathComponent()).path
            let rel = dir.hasPrefix(base + "/") ? String(dir.dropFirst(base.count + 1)) : ""
            var name = url.deletingPathExtension().lastPathComponent
            if name.lowercased() == "index" { name = url.deletingLastPathComponent().lastPathComponent }
            out.append(DeckEntry(url: url, name: name, rel: rel, size: values?.fileSize ?? 0, kind: kind))
            if out.count >= 300 { break }
        }
        return out.sorted {
            let a = $0.rel.isEmpty ? 0 : 1, b = $1.rel.isEmpty ? 0 : 1
            if a != b { return a < b }
            if $0.rel != $1.rel { return $0.rel.localizedStandardCompare($1.rel) == .orderedAscending }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
    }

    /// Reads the file's bytes for the markers Claude decks carry.
    static func classify(_ url: URL) -> DeckEntry.Kind {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return .html }
        func has(_ s: String) -> Bool { data.range(of: Data(s.utf8)) != nil }
        if has("__EMBEDDED_DECK__") { return .embedded }          // a presenter carrying a deck
        if has("Drop a deck to present") { return .presenter }    // a presenter on its own
        if has("deck-stage") { return .deck }
        return .html
    }

    /// Unpacks a zip once into the caches folder; later opens of the same file reuse it.
    static func unzip(_ zip: URL) throws -> URL {
        let fm = FileManager.default
        let attrs = try? fm.attributesOfItem(atPath: zip.path)
        let stamp = "\(zip.path)|\((attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0)|\((attrs?[.size] as? NSNumber)?.intValue ?? 0)"
        let dir = support(.cachesDirectory, "Unzipped")
            .appendingPathComponent(hash(stamp), isDirectory: true)
            .appendingPathComponent(zip.deletingPathExtension().lastPathComponent, isDirectory: true)
        if fm.fileExists(atPath: dir.path) { return dir }
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        p.arguments = ["-x", "-k", zip.path, dir.path]
        try p.run(); p.waitUntilExit()
        guard p.terminationStatus == 0 else {
            try? fm.removeItem(at: dir)
            throw CocoaError(.fileReadCorruptFile)
        }
        return dir
    }

    // MARK: Saving

    /// Copies the file into Backups before it is overwritten, keeping the last few per deck.
    /// Names carry the deck's name (its folder's, for an index.html) and a short hash of its path,
    /// so two decks with the same file name never share, or prune, each other's backups.
    @discardableResult
    static func backup(_ file: URL) throws -> URL {
        let fm = FileManager.default
        let dir = backupsFolder
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH.mm.ss"
        var name = file.deletingPathExtension().lastPathComponent
        if name.lowercased() == "index" { name = file.deletingLastPathComponent().lastPathComponent }
        name = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        let prefix = "\(name) – \(hash(DeckServer.canonical(file).path).prefix(8)) "
        let dest = dir.appendingPathComponent("\(prefix)\(f.string(from: Date())).\(file.pathExtension)")
        try? fm.removeItem(at: dest)
        try fm.copyItem(at: file, to: dest)
        if let all = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
            // The timestamp sorts by name; a copy keeps the original's modification date, so that can't be used.
            let mine = all.filter { $0.lastPathComponent.hasPrefix(prefix) }
                .sorted { $0.lastPathComponent > $1.lastPathComponent }
            mine.dropFirst(10).forEach { try? fm.removeItem(at: $0) }
        }
        return dest
    }

    /// Set by the self-test, so test saves never touch the user's Backups folder.
    static var backupsOverride: URL?

    static var backupsFolder: URL {
        if let o = backupsOverride {
            try? FileManager.default.createDirectory(at: o, withIntermediateDirectories: true)
            return o
        }
        return support(.applicationSupportDirectory, "Backups")
    }

    /// Writes a deck over itself. The new file replaces the old one in a single step that keeps
    /// its permissions, creation date and Finder tags; if that is not possible, an atomic write.
    static func writeInPlace(_ data: Data, to file: URL) throws {
        let fm = FileManager.default
        var scratch: URL?
        defer { scratch.map { try? fm.removeItem(at: $0) } }
        do {
            let dir = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: file, create: true)
            scratch = dir
            let tmp = dir.appendingPathComponent(file.lastPathComponent)
            try data.write(to: tmp)
            _ = try fm.replaceItemAt(file, withItemAt: tmp)
        } catch {
            try data.write(to: file, options: .atomic)
        }
    }

    // MARK: Helpers

    static func support(_ kind: FileManager.SearchPathDirectory, _ name: String) -> URL {
        let base = FileManager.default.urls(for: kind, in: .userDomainMask)[0]
            .appendingPathComponent("Deck Presenter", isDirectory: true)
            .appendingPathComponent(name, isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }

    static func display(_ url: URL) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let p = url.path
        return p.hasPrefix(home + "/") ? "~" + p.dropFirst(home.count) : p
    }

    static func hash(_ s: String) -> String {
        var h: UInt64 = 0xcbf29ce484222325
        for b in s.utf8 { h ^= UInt64(b); h = h &* 0x100000001b3 }
        return String(h, radix: 16)
    }
}

private extension URL {
    var modDate: Date? { (try? resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate }
}

// MARK: - Recent decks

/// Recently opened files and folders, kept as bookmarks so they still open after a move or,
/// in a sandboxed build, without asking again.
enum Recents {
    private static let key = "recentDecks"
    private static let limit = 8
    /// Self-tests leave the user's recent decks alone.
    static var frozen = false

    static func add(_ url: URL) {
        guard !frozen else { return }
        var items = load().filter { $0.path != url.path }
        let mark = (try? url.bookmarkData(options: [.withSecurityScope], includingResourceValuesForKeys: nil, relativeTo: nil))
            ?? (try? url.bookmarkData())
        items.insert(Item(path: url.path, bookmark: mark), at: 0)
        save(Array(items.prefix(limit)))
    }

    static func remove(_ path: String) {
        guard !frozen else { return }
        save(load().filter { $0.path != path })
    }

    static func clear() { save([]) }

    static func urls() -> [URL] {
        load().compactMap { item in
            var stale = false
            if let b = item.bookmark,
               let u = (try? URL(resolvingBookmarkData: b, options: [.withSecurityScope], relativeTo: nil, bookmarkDataIsStale: &stale))
                ?? (try? URL(resolvingBookmarkData: b, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)) {
                return u
            }
            let u = URL(fileURLWithPath: item.path)
            return FileManager.default.fileExists(atPath: u.path) ? u : nil
        }
    }

    static func json() -> [[String: Any]] {
        urls().map { u in
            var name = u.deletingPathExtension().lastPathComponent
            if name.lowercased() == "index" { name = u.deletingLastPathComponent().lastPathComponent }
            return ["name": name, "path": u.path, "display": DeckLibrary.display(u.deletingLastPathComponent())]
        }
    }

    private struct Item: Codable { let path: String; let bookmark: Data? }

    private static func load() -> [Item] {
        guard let data = UserDefaults.standard.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([Item].self, from: data)) ?? []
    }

    private static func save(_ items: [Item]) {
        UserDefaults.standard.set(try? JSONEncoder().encode(items), forKey: key)
    }
}

// MARK: - Presenter settings

/// The presenter's own key/value store (layout, running order, hidden slides, edits).
enum PresenterStore {
    private static let key = "presenterStore"
    /// Set by the self-test: everything is kept in memory, so a test never changes what the
    /// user sees next time (layout, running order, edits).
    static var volatile: [String: String]?

    static var all: [String: String] {
        volatile ?? UserDefaults.standard.dictionary(forKey: key) as? [String: String] ?? [:]
    }

    static func set(_ k: String, _ v: String?) {
        var d = all
        d[k] = v
        if volatile != nil { volatile = d } else { UserDefaults.standard.set(d, forKey: key) }
    }
}

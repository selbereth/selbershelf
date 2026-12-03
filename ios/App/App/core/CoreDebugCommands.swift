#if DEBUG
import Foundation
import WebKit

/// DEBUG builds only: the iOS counterpart of Android's CoreDebugReceiver (adb broadcasts). The simulator has no broadcast, so the host
/// writes `Documents/debug-commands.json` (a JSON array of commands) and this polls for the file every 0.5 s, runs the commands in order,
/// deletes the file and appends one line per result to `Documents/debug-results.log` (also NSLog, tag `[core debug]`).
///
///   {"action":"importBook","path":"<host file>","id":"local-debug-epub-book","title":"Debug EPUB"}
///       copies the EPUB into Documents/debug-books and saves it as a downloaded book with no server (the same shape as the Android
///       importBook: serverConnectionConfigId "debug-local-only", so no server is ever asked for it)
///   {"action":"call","method":"readAloud.begin","args":{...}}     a call up to the core (connector core)
///   {"action":"emit","connector":"player","event":"mediaKey","data":{...}}     a native event into the core
///   {"action":"store","collection":"readAloud","key":"session"}  reads the core store (never the device or secure collections)
///   {"action":"js","script":"..."}                                evaluates JavaScript in the app's web view (the reader screen)
///
/// Compiled out of release builds. Nothing here is reachable without the host writing the file.
enum CoreDebugCommands {
    /// The app's web view, set by MyViewController once it exists (js action)
    static weak var webView: WKWebView?
    private static var timer: Timer?

    static func start() {
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in poll() }
        NSLog("[core debug] command file polling started")
    }

    private static var docs: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0] }

    private static func poll() {
        let file = docs.appendingPathComponent("debug-commands.json")
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        let data = (try? Data(contentsOf: file)) ?? Data()
        try? FileManager.default.removeItem(at: file)
        guard let list = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] else {
            result("bad command file (not a JSON array of objects)")
            return
        }
        for command in list { run(command) }
    }

    private static func result(_ text: String) {
        NSLog("[core debug] %@", text)
        let line = "\(Int(Date().timeIntervalSince1970)) \(text)\n"
        let log = docs.appendingPathComponent("debug-results.log")
        if let handle = try? FileHandle(forWritingTo: log) {
            handle.seekToEndOfFile()
            handle.write(line.data(using: .utf8) ?? Data())
            handle.closeFile()
        } else {
            try? line.write(to: log, atomically: false, encoding: .utf8)
        }
    }

    private static func run(_ command: [String: Any]) {
        let action = (command["action"] as? String) ?? ""
        switch action {
        case "importBook":
            do {
                let info = try importBook(path: (command["path"] as? String) ?? "",
                                          id: (command["id"] as? String) ?? "local-debug-epub-book",
                                          title: (command["title"] as? String) ?? "Debug EPUB")
                result("importBook ok \(info)")
            } catch {
                result("importBook failed: \(error.localizedDescription)")
            }
        case "call":
            let method = (command["method"] as? String) ?? ""
            let args = (command["args"] as? [String: Any]) ?? [:]
            let started = Date()
            CoreHost.shared.callUp("core", method, args, timeoutMs: 60000) { ok, json in
                let ms = Int(Date().timeIntervalSince(started) * 1000)
                result("call \(method) ok=\(ok) \(ms) ms \(String(json.prefix(400)))")
            }
        case "emit":
            let connector = (command["connector"] as? String) ?? ""
            let event = (command["event"] as? String) ?? ""
            CoreHost.shared.emit(connector, event, (command["data"] as? [String: Any]) ?? [:])
            result("emit \(connector).\(event) sent")
        case "store":
            let collection = (command["collection"] as? String) ?? ""
            let key = (command["key"] as? String) ?? ""
            // The device and secure collections hold tokens: they are never read through the debug hook
            guard !["device", "secure"].contains(collection) else { return result("store \(collection) refused") }
            let value = StoreConnector.shared.getSync(collection, key) ?? "null"
            result("store \(collection)/\(key) = \(String(value.prefix(600)))")
        case "js":
            let script = (command["script"] as? String) ?? ""
            guard let web = webView else { return result("js: no web view") }
            web.evaluateJavaScript(script) { value, error in
                result("js ok=\(error == nil) \(String(describing: value ?? error?.localizedDescription ?? "nil").prefix(400))")
            }
        default:
            result("unknown debug action '\(action)'")
        }
    }

    /// Copies the EPUB into Documents/debug-books and saves the item through the store (Database), as a download would. Returns the
    /// facts the host checks (the id, the byte count, the path the file was copied to).
    static func importBook(path: String, id: String, title: String) throws -> String {
        guard FileManager.default.fileExists(atPath: path) else { throw CocoaError(.fileNoSuchFile) }
        let folder = "debug-books"
        let dir = docs.appendingPathComponent(folder, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let fileName = "\(id).epub"
        let target = dir.appendingPathComponent(fileName)
        try? FileManager.default.removeItem(at: target)
        try FileManager.default.copyItem(at: URL(fileURLWithPath: path), to: target)
        let size = ((try FileManager.default.attributesOfItem(atPath: target.path)[.size]) as? NSNumber)?.intValue ?? 0
        let relative = "\(folder)/\(fileName)"

        let file = LocalFile()
        file.id = "\(id)-epub"
        file.filename = fileName
        file._contentUrl = relative
        file.mimeType = "application/epub+zip"
        file.size = size

        let ebook = EBookFile()
        ebook.ebookFormat = "epub"
        ebook._contentUrl = relative
        ebook.localFileId = file.id

        let meta = Metadata()
        meta.title = title
        let media = MediaType()
        media.metadata = meta
        media.ebookFile = ebook

        let item = LocalLibraryItem()
        item.id = id
        item.basePath = folder
        item._contentUrl = folder
        item.mediaType = "book"
        item.isLocal = true
        item.serverConnectionConfigId = "debug-local-only"
        item.media = media
        item.localFiles.append(file)
        try Database.shared.saveLocalLibraryItem(localLibraryItem: item)
        return "id=\(id) title=\(title) bytes=\(size) file=\(relative)"
    }
}
#endif

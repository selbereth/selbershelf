//
//  BookConnectorTests.swift
//  AudiobookshelfUnitTests
//
//  The bytes of a local EPUB for the core (BookConnector, CoreConnectors.swift). It mirrors android/.../core/BookConnectorTest: a read
//  is at most pieceBytes, never past the end of the book, and an offset outside the book is an error.
//

import XCTest
@testable import Audiobookshelf

final class BookConnectorTests: XCTestCase {
    private func tempFile(_ bytes: [UInt8]) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".epub")
        try Data(bytes).write(to: url)
        return url
    }

    func testPieceLengthIsCappedAtThePieceAndTheEndOfTheBook() {
        XCTAssertEqual(BookConnector.pieceLength(requested: 10, offset: 0, size: 100), 10)
        XCTAssertEqual(BookConnector.pieceLength(requested: 10, offset: 95, size: 100), 5)
        XCTAssertEqual(BookConnector.pieceLength(requested: 1 << 30, offset: 0, size: 1 << 30), BookConnector.pieceBytes)
        XCTAssertEqual(BookConnector.pieceLength(requested: -5, offset: 0, size: 100), 0)
    }

    func testReadPieceReturnsTheBytesFromTheOffset() throws {
        let url = try tempFile([0, 1, 2, 3, 4, 5, 6, 7])
        defer { try? FileManager.default.removeItem(at: url) }
        XCTAssertEqual(try BookConnector.readPiece(file: url, offset: 2, requested: 3), Data([2, 3, 4]))
        XCTAssertEqual(try BookConnector.readPiece(file: url, offset: 6, requested: 10), Data([6, 7]))
    }

    func testReadPieceOutsideTheBookThrows() throws {
        let url = try tempFile([0, 1, 2])
        defer { try? FileManager.default.removeItem(at: url) }
        XCTAssertThrowsError(try BookConnector.readPiece(file: url, offset: 4, requested: 1))
        XCTAssertThrowsError(try BookConnector.readPiece(file: url, offset: -1, requested: 1))
    }
}

/// A stub for the server: every request goes to `answer`, and each one is recorded (the headers only; the URL never has a token).
final class BookStubProtocol: URLProtocol {
    struct Answer {
        var status = 200
        var headers: [String: String] = [:]
        var body = Data()
        var fails: URLError.Code? = nil
    }
    static var answer: (URLRequest) -> Answer = { _ in Answer() }
    static var requests: [URLRequest] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        BookStubProtocol.requests.append(request)
        let a = BookStubProtocol.answer(request)
        if let code = a.fails {
            client?.urlProtocol(self, didFailWithError: URLError(code))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: a.status, httpVersion: "HTTP/1.1", headerFields: a.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if !a.body.isEmpty { client?.urlProtocol(self, didLoad: a.body) }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class BookConnectorServerTests: XCTestCase {
    private let configId = "cfg-test"
    private let itemId = "li-test-1"
    private let token = "TEST-TOKEN-NEVER-LOGGED"
    private var cacheDir: URL!
    private var savedSession: URLSession!
    private var savedServer: ((String) -> (address: String, token: String)?)!
    private var savedDirectory: URL!
    private var savedLimit: Int!

    override func setUp() {
        super.setUp()
        cacheDir = FileManager.default.temporaryDirectory.appendingPathComponent("book-server-tests-\(UUID().uuidString)", isDirectory: true)
        savedSession = BookConnector.session
        savedServer = BookConnector.serverConnection
        savedDirectory = BookConnector.cacheDirectory
        savedLimit = BookConnector.cacheLimit
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BookStubProtocol.self]
        BookConnector.session = URLSession(configuration: config)
        BookConnector.cacheDirectory = cacheDir
        BookConnector.serverConnection = { [token, configId] id in id == configId ? ("https://books.test", token) : nil }
        BookStubProtocol.requests = []
        BookStubProtocol.answer = { _ in BookStubProtocol.Answer() }
    }

    override func tearDown() {
        BookConnector.session = savedSession
        BookConnector.serverConnection = savedServer
        BookConnector.cacheDirectory = savedDirectory
        BookConnector.cacheLimit = savedLimit
        try? FileManager.default.removeItem(at: cacheDir)
        super.tearDown()
    }

    private func bytes(_ n: Int, seed: UInt8 = 7) -> Data { Data((0..<n).map { UInt8(truncatingIfNeeded: $0) &+ seed }) }

    /// Calls `open` and waits for the answer: (ok, the JSON or the message)
    private func open(_ connector: BookConnector, item: String? = nil, config: String? = nil) -> (Bool, String) {
        var result: (Bool, String) = (false, "no answer")
        let done = expectation(description: "open answered")
        connector.call("open", ["libraryItemId": item ?? itemId, "serverConnectionConfigId": config ?? configId]) { ok, text in
            result = (ok, text)
            done.fulfill()
        }
        wait(for: [done], timeout: 10)
        return result
    }

    private func handle(_ json: String) -> (size: Int, handle: String) {
        let obj = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] ?? [:]
        return ((obj["size"] as? NSNumber)?.intValue ?? -1, obj["handle"] as? String ?? "")
    }

    private func read(_ connector: BookConnector, _ h: String, size: Int) -> Data {
        var out = Data()
        var offset = 0
        while offset < size {
            var piece = Data()
            let done = expectation(description: "read answered")
            connector.call("read", ["handle": h, "offset": offset, "length": min(BookConnector.pieceBytes, size - offset)]) { ok, text in
                XCTAssertTrue(ok, text)
                let obj = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
                piece = Data(base64Encoded: obj["base64"] as? String ?? "") ?? Data()
                done.fulfill()
            }
            wait(for: [done], timeout: 10)
            out.append(piece)
            offset += piece.count
            if piece.isEmpty { break }
        }
        return out
    }

    private func release(_ connector: BookConnector, _ h: String) {
        connector.call("release", ["handle": h]) { _, _ in }
        // release is answered at once; a read after it is the proof it ran
        let done = expectation(description: "released")
        connector.call("read", ["handle": h, "offset": 0, "length": 1]) { _, _ in done.fulfill() }
        wait(for: [done], timeout: 10)
    }

    private func epubFiles() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: cacheDir.path)) ?? []).filter { $0.hasSuffix(".epub") }
    }

    func testFirstOpenDownloadsTheBookAndReadsItBack() {
        let body = bytes(1500)
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v1\""], body: body) }
        let connector = BookConnector()
        let (ok, json) = open(connector)
        XCTAssertTrue(ok, json)
        let (size, h) = handle(json)
        XCTAssertEqual(size, body.count)
        XCTAssertEqual(read(connector, h, size: size), body)
        release(connector, h)
        XCTAssertEqual(epubFiles().count, 1, "a server book stays in the cache after release")
        XCTAssertEqual(BookStubProtocol.requests.first?.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        XCTAssertEqual(BookStubProtocol.requests.first?.url?.absoluteString, "https://books.test/api/items/\(itemId)/ebook", "the token is in the header only, never in the URL")
    }

    func testSecondOpenReusesTheCacheWhenTheServerSaysNotModified() {
        let body = bytes(900)
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v1\""], body: body) }
        let connector = BookConnector()
        _ = open(connector)
        BookStubProtocol.requests = []
        BookStubProtocol.answer = { _ in .init(status: 304, headers: ["ETag": "\"v1\""]) }
        let (ok, json) = open(connector)
        XCTAssertTrue(ok, json)
        XCTAssertEqual(BookStubProtocol.requests.count, 1)
        XCTAssertEqual(BookStubProtocol.requests.first?.value(forHTTPHeaderField: "If-None-Match"), "\"v1\"")
        let (size, h) = handle(json)
        XCTAssertEqual(read(connector, h, size: size), body, "the cached copy is read")
        release(connector, h)
        XCTAssertEqual(epubFiles().count, 1)
    }

    func testAChangedServerFileIsDownloadedAgain() {
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v1\""], body: self.bytes(400, seed: 1)) }
        let connector = BookConnector()
        _ = open(connector)
        let newer = bytes(600, seed: 9)
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v2\""], body: newer) }
        let (ok, json) = open(connector)
        XCTAssertTrue(ok, json)
        let (size, h) = handle(json)
        XCTAssertEqual(read(connector, h, size: size), newer)
        release(connector, h)
        XCTAssertEqual(epubFiles().count, 1, "the old copy is replaced, not kept beside the new one")
    }

    func testA401AnswersUnauthorizedForTheCoreToRefresh() {
        BookStubProtocol.answer = { _ in .init(status: 401) }
        let (ok, json) = open(BookConnector())
        XCTAssertFalse(ok)
        XCTAssertEqual(json, "unauthorized", "book.js refreshes the login on exactly this message")
        XCTAssertTrue(epubFiles().isEmpty)
    }

    func testOfflineUsesTheCachedCopy() {
        let body = bytes(700)
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v1\""], body: body) }
        let connector = BookConnector()
        _ = open(connector)
        BookStubProtocol.answer = { _ in .init(fails: .notConnectedToInternet) }
        let (ok, json) = open(connector)
        XCTAssertTrue(ok, json)
        let (size, h) = handle(json)
        XCTAssertEqual(read(connector, h, size: size), body)
    }

    func testOfflineWithoutACopyGivesAClearError() {
        BookStubProtocol.answer = { _ in .init(fails: .notConnectedToInternet) }
        let (ok, json) = open(BookConnector())
        XCTAssertFalse(ok)
        XCTAssertEqual(json, BookConnector.offlineMessage)
        XCTAssertTrue(epubFiles().isEmpty)
    }

    func testAnIncompleteDownloadIsRefusedAndTheOldCopyKept() {
        let good = bytes(800, seed: 3)
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v1\""], body: good) }
        let connector = BookConnector()
        _ = open(connector)
        // The server promises 5000 bytes and sends 100: the new copy must not replace the whole one
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"v2\"", "Content-Length": "5000"], body: self.bytes(100)) }
        let (ok, _) = open(connector)
        XCTAssertFalse(ok)
        XCTAssertEqual(epubFiles().count, 1, "no partial file is left as a book")
        XCTAssertTrue(((try? FileManager.default.contentsOfDirectory(atPath: cacheDir.path)) ?? []).allSatisfy { !$0.hasSuffix(".part") })
        BookStubProtocol.answer = { _ in .init(fails: .notConnectedToInternet) }
        let (again, json) = open(connector)
        XCTAssertTrue(again, json)
        let (size, h) = handle(json)
        XCTAssertEqual(read(connector, h, size: size), good, "the copy from before the failed download is still whole")
    }

    func testTheCacheKeepsOnlyTheNewestBooks() {
        BookConnector.cacheLimit = 2
        let connector = BookConnector()
        for (i, id) in ["li-a", "li-b", "li-c"].enumerated() {
            BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"\(id)\""], body: self.bytes(50 + i)) }
            let (ok, json) = open(connector, item: id)
            XCTAssertTrue(ok, json)
            let (_, h) = handle(json)
            release(connector, h)
            // the modification times must differ for the order to be known
            Thread.sleep(forTimeInterval: 0.05)
        }
        XCTAssertEqual(epubFiles().count, 2)
    }

    func testABookInUseIsNotEvictedWhileOpen() {
        BookConnector.cacheLimit = 1
        let connector = BookConnector()
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"a\""], body: self.bytes(60)) }
        let (okA, jsonA) = open(connector, item: "li-a")
        XCTAssertTrue(okA, jsonA)
        let (sizeA, hA) = handle(jsonA)
        Thread.sleep(forTimeInterval: 0.05)
        BookStubProtocol.answer = { _ in .init(status: 200, headers: ["ETag": "\"b\""], body: self.bytes(61)) }
        let (okB, jsonB) = open(connector, item: "li-b")
        XCTAssertTrue(okB, jsonB)
        XCTAssertEqual(read(connector, hA, size: sizeA), bytes(60), "the book still open is not deleted by the eviction")
        release(connector, hA)
        release(connector, handle(jsonB).handle)
    }

    func testAnUnknownServerConnectionIsAnError() {
        BookStubProtocol.answer = { _ in .init(status: 200, body: Data()) }
        let (ok, json) = open(BookConnector(), config: "no-such-config")
        XCTAssertFalse(ok)
        XCTAssertEqual(json, "No server connection")
        XCTAssertTrue(BookStubProtocol.requests.isEmpty, "nothing is sent without a server")
    }
}

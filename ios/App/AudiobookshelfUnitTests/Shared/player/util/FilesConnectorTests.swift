//
//  FilesConnectorTests.swift
//  AudiobookshelfUnitTests
//
//  The native half of the old-data cleanup (FilesConnector in CoreConnectors.swift): the listing reports facts without following
//  links, and the removal takes only a plain name in Documents. The rules for what is old are tested in Node (utils/core/oldData.test.js).
//  Runs in the test host's own Documents (the simulator app container) with throwaway names, removed again in tearDown.
//

import XCTest
@testable import Audiobookshelf

final class FilesConnectorTests: XCTestCase {
    private let fm = FileManager.default
    private var docs: URL { FilesConnector.documents }
    private let folder = "0a1b2c3d-0000-4000-8000-0000000fc001"
    private let outside = "fc-test-outside-\(UUID().uuidString)"

    override func tearDown() {
        try? fm.removeItem(at: docs.appendingPathComponent(folder))
        try? fm.removeItem(at: docs.appendingPathComponent(outside))
        try? fm.removeItem(at: docs.deletingLastPathComponent().appendingPathComponent(outside))
    }

    private func makeFolder(excluded: Bool, link: Bool) throws {
        var url = docs.appendingPathComponent(folder)
        try fm.createDirectory(at: url, withIntermediateDirectories: true)
        try Data(count: 1000).write(to: url.appendingPathComponent("a.mp3"))
        try fm.createDirectory(at: url.appendingPathComponent("sub"), withIntermediateDirectories: true)
        try Data(count: 24).write(to: url.appendingPathComponent("sub/b.jpg"))
        if link {
            // A link to a folder outside with a big file: its size must not be counted, and the link is reported
            let target = docs.appendingPathComponent(outside)
            try fm.createDirectory(at: target, withIntermediateDirectories: true)
            try Data(count: 5000).write(to: target.appendingPathComponent("big"))
            try fm.createSymbolicLink(at: url.appendingPathComponent("link"), withDestinationURL: target)
        }
        var values = URLResourceValues()
        values.isExcludedFromBackup = excluded
        try url.setResourceValues(values)
    }

    private func entry(_ name: String) -> [String: Any]? { FilesConnector.listDocuments().first { $0["name"] as? String == name } }

    func testListReportsSizeTypeBackupFlagAndNewestTime() throws {
        try makeFolder(excluded: true, link: false)
        let e = try XCTUnwrap(entry(folder))
        XCTAssertEqual(e["type"] as? String, "dir")
        XCTAssertEqual(e["bytes"] as? Int, 1024)
        XCTAssertEqual(e["links"] as? Int, 0)
        XCTAssertEqual(e["others"] as? Int, 0)
        XCTAssertEqual(e["excludedFromBackup"] as? Bool, true)
        XCTAssertGreaterThan(e["newestMs"] as? Double ?? 0, (Date().timeIntervalSince1970 - 600) * 1000)
    }

    func testListCountsALinkInsideAndDoesNotFollowIt() throws {
        try makeFolder(excluded: false, link: true)
        let e = try XCTUnwrap(entry(folder))
        XCTAssertEqual(e["links"] as? Int, 1)
        XCTAssertEqual(e["bytes"] as? Int, 1024, "the linked folder's file is not counted")
        XCTAssertEqual(e["excludedFromBackup"] as? Bool, false)
    }

    func testRemoveRefusesAnythingButAPlainName() throws {
        // A throwaway folder next to Documents: a path with .. must never reach it
        let sibling = docs.deletingLastPathComponent().appendingPathComponent(outside)
        try fm.createDirectory(at: sibling, withIntermediateDirectories: true)
        for bad in ["", ".", "..", "../\(outside)", "\(folder)/a.mp3", "a\0b"] {
            XCTAssertEqual(FilesConnector.removeFromDocuments(bad)["removed"] as? Bool, false, bad)
        }
        XCTAssertEqual(FilesConnector.removeFromDocuments(nil)["removed"] as? Bool, false)
        XCTAssertTrue(fm.fileExists(atPath: sibling.path))
    }

    func testRemoveDeletesTheNamedFolderAndIsIdempotent() throws {
        try makeFolder(excluded: true, link: true)
        let r = FilesConnector.removeFromDocuments(folder)
        XCTAssertEqual(r["removed"] as? Bool, true)
        XCTAssertFalse(fm.fileExists(atPath: docs.appendingPathComponent(folder).path))
        XCTAssertTrue(fm.fileExists(atPath: docs.appendingPathComponent(outside).appendingPathComponent("big").path), "a link's target is not deleted")
        let again = FilesConnector.removeFromDocuments(folder)
        XCTAssertEqual(again["removed"] as? Bool, true)
        XCTAssertEqual(again["missing"] as? Bool, true)
    }
}

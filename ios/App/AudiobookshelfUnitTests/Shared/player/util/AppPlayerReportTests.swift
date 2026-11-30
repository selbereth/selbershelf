//
//  AppPlayerReportTests.swift
//  AudiobookshelfUnitTests
//
//  What the app's player tells the JS core (PlayerConnector.swift, AppPlayerReport). The resume rewind these tests covered before
//  (PlayerTimeUtils) is now the core's rule, tested in Node (utils/core/player.test.js).
//

import XCTest
@testable import Audiobookshelf

final class AppPlayerReportTests: XCTestCase {

    private func session(local: LocalLibraryItem?, episodeId: String? = nil) -> PlaybackSession {
        PlaybackSession(id: "ps1", libraryItemId: "li1", episodeId: episodeId, mediaType: "book", mediaMetadata: nil,
                        duration: 100, playMethod: local == nil ? 0 : 3, timeListening: 0, currentTime: 12,
                        localLibraryItem: local, serverConnectionConfigId: "c1")
    }

    private func localItem() -> LocalLibraryItem {
        let item = LocalLibraryItem()
        item.id = "local_1"
        item.mediaType = "book"
        return item
    }

    func testLocalBookHasTheCoreFields() {
        let json = AppPlayerReport.sessionJson(session(local: localItem()))
        XCTAssertEqual(json["id"] as? String, "ps1")
        XCTAssertEqual(json["localLibraryItemId"] as? String, "local_1")
        XCTAssertTrue(json["localEpisodeId"] is NSNull)
        XCTAssertEqual(json["playMethod"] as? Int, 3)
        XCTAssertEqual(json["currentTime"] as? Double, 12)
        XCTAssertEqual(json["serverConnectionConfigId"] as? String, "c1")
    }

    func testLocalEpisodeIdIsTheEpisodeId() {
        let json = AppPlayerReport.sessionJson(session(local: localItem(), episodeId: "ep1"))
        XCTAssertEqual(json["localEpisodeId"] as? String, "ep1")
    }

    func testServerSessionHasNoLocalIds() {
        let json = AppPlayerReport.sessionJson(session(local: nil, episodeId: "ep1"))
        XCTAssertTrue(json["localLibraryItemId"] is NSNull)
        XCTAssertTrue(json["localEpisodeId"] is NSNull)
        XCTAssertEqual(json["episodeId"] as? String, "ep1")
    }

    func testStateIsStampedWithTheTimeItHappened() {
        let data = AppPlayerReport.stateData("paused", sessionId: "ps1", playing: false, positionSec: 42.5, rate: 1.5, atMs: 123)
        XCTAssertEqual(data["reason"] as? String, "paused")
        XCTAssertEqual(data["sessionId"] as? String, "ps1")
        XCTAssertEqual(data["playing"] as? Bool, false)
        XCTAssertEqual(data["positionSec"] as? Double, 42.5)
        XCTAssertEqual(data["atMs"] as? Int, 123)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(data))
    }

    func testANonFiniteStateIsStillValidJson() {
        let data = AppPlayerReport.stateData("closed", sessionId: nil, playing: false, positionSec: .nan, rate: .infinity)
        XCTAssertEqual(data["positionSec"] as? Double, 0)
        XCTAssertEqual(data["rate"] as? Double, 1)
        XCTAssertTrue(data["sessionId"] is NSNull)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(data))
    }
}

//
//  ApiClientRefreshTests.swift
//  AudiobookshelfUnitTests
//
//  The 401 path of ApiClient: native asks the JS core to refresh (the core owns refresh and sign-out), and only takes the access token
//  the core stored. The core's own rules are tested in Node (utils/core/api.test.js). The core is replaced here by a stub.
//

import XCTest
@testable import Audiobookshelf

final class ApiClientRefreshTests: XCTestCase {
    private let id = "refresh-test-\(UUID().uuidString)"
    private var savedAskCore: ((String, @escaping (Bool, String) -> Void) -> Void)!
    private var asked: [String] = []

    override func setUp() {
        super.setUp()
        savedAskCore = ApiClient.askCoreToRefresh
        asked = []
    }

    override func tearDown() {
        ApiClient.askCoreToRefresh = savedAskCore
        _ = SecureConnector.remove(TokenKeys.access(id))
        super.tearDown()
    }

    private func stubCore(ok: Bool, json: String) {
        ApiClient.askCoreToRefresh = { [unowned self] serverConnectionConfigId, reply in
            self.asked.append(serverConnectionConfigId)
            reply(ok, json)
        }
    }

    private func refresh(_ completion: @escaping (String?) -> Void) {
        let done = expectation(description: "refresh answered")
        ApiClient.refreshedAccessToken(serverConnectionConfigId: id) { token in
            completion(token)
            done.fulfill()
        }
        wait(for: [done], timeout: 5)
    }

    func testCoreSuccessReturnsTheAccessTokenItStored() {
        _ = SecureConnector.setValue(TokenKeys.access(id), "new-access")
        stubCore(ok: true, json: #"{"result":"success","accessToken":"new-access"}"#)
        var got: String?
        refresh { got = $0 }
        XCTAssertEqual(asked, [id], "the core is asked once, for this connection")
        XCTAssertEqual(got, "new-access")
    }

    func testCoreSuccessWithNothingStoredGivesNoToken() {
        _ = SecureConnector.remove(TokenKeys.access(id))
        stubCore(ok: true, json: #"{"result":"success"}"#)
        var got: String? = "unset"
        refresh { got = $0 }
        XCTAssertNil(got)
    }

    func testCoreRejectedGivesNoToken() {
        _ = SecureConnector.setValue(TokenKeys.access(id), "old-access")
        stubCore(ok: true, json: #"{"result":"rejected"}"#)
        var got: String? = "unset"
        refresh { got = $0 }
        XCTAssertNil(got, "a refused login is not retried with the old token")
    }

    func testCoreTransientOrTimeoutGivesNoToken() {
        stubCore(ok: true, json: #"{"result":"transient"}"#)
        var got: String? = "unset"
        refresh { got = $0 }
        XCTAssertNil(got)

        stubCore(ok: false, json: "timeout")
        refresh { got = $0 }
        XCTAssertNil(got, "a core that does not answer in time fails the request")
    }
}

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

package com.audiobookshelf.app.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The bounds of the book reads (BookConnector.pieceLength / readPiece) and the library item ids that become URLs */
class BookConnectorTest {
  @get:Rule val tmp = TemporaryFolder()

  private val piece = BookConnector.PIECE_BYTES.toLong()

  @Test fun pieceIsCappedAtTheLimit() {
    assertEquals(BookConnector.PIECE_BYTES, BookConnector.pieceLength(10 * piece, 0, 100 * piece))
    assertEquals(BookConnector.PIECE_BYTES, BookConnector.pieceLength(piece, 0, 100 * piece))
  }

  @Test fun pieceIsNeverPastTheEndOfTheBook() {
    assertEquals(3, BookConnector.pieceLength(piece, 0, 3))
    assertEquals(10, BookConnector.pieceLength(piece, 90, 100))
    assertEquals(0, BookConnector.pieceLength(piece, 100, 100))
  }

  @Test fun requestedLengthIsRespectedWhenSmaller() {
    assertEquals(7, BookConnector.pieceLength(7, 0, 100))
  }

  @Test fun negativeOrZeroRequestsGiveNothing() {
    assertEquals(0, BookConnector.pieceLength(0, 0, 100))
    assertEquals(0, BookConnector.pieceLength(-5, 0, 100))
  }

  @Test fun offsetOutsideTheBookIsRefused() {
    assertThrows(IllegalArgumentException::class.java) { BookConnector.pieceLength(10, -1, 100) }
    assertThrows(IllegalArgumentException::class.java) { BookConnector.pieceLength(10, 101, 100) }
  }

  @Test fun readPieceReturnsTheRequestedBytes() {
    val file = bookFile(ByteArray(2000) { (it % 251).toByte() })
    assertArrayEquals(file.readBytes().copyOfRange(100, 160), BookConnector.readPiece(file, 100, 60))
  }

  @Test fun readPieceAtTheEndIsShort() {
    val data = ByteArray(1000) { it.toByte() }
    val file = bookFile(data)
    assertArrayEquals(data.copyOfRange(990, 1000), BookConnector.readPiece(file, 990, piece))
    assertEquals(0, BookConnector.readPiece(file, 1000, piece).size)
  }

  @Test fun bookBiggerThanOnePieceIsReassembledFromPieces() {
    val data = ByteArray(BookConnector.PIECE_BYTES * 2 + 123) { (it * 7).toByte() }
    val file = bookFile(data)
    val out = ArrayList<Byte>()
    var offset = 0L
    val size = file.length()
    while (offset < size) {
      val got = BookConnector.readPiece(file, offset, piece)
      assertEquals(true, got.size <= BookConnector.PIECE_BYTES)
      require(got.isNotEmpty())
      got.forEach { out.add(it) }
      offset += got.size
    }
    assertArrayEquals(data, out.toByteArray())
  }

  @Test fun libraryItemIdBecomesTheEbookEndpoint() {
    assertEquals("/api/items/li-1_AbC/ebook", BookConnector.libraryItemEndpoint("li-1_AbC"))
  }

  @Test fun libraryItemIdWithPathCharactersIsRefused() {
    assertThrows(IllegalArgumentException::class.java) { BookConnector.libraryItemEndpoint("../x") }
    assertThrows(IllegalArgumentException::class.java) { BookConnector.libraryItemEndpoint("a/b") }
    assertThrows(IllegalArgumentException::class.java) { BookConnector.libraryItemEndpoint("") }
  }

  private fun bookFile(data: ByteArray): File = tmp.newFile().also { it.writeBytes(data) }
}

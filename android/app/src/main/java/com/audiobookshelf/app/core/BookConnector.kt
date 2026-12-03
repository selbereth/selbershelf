package com.audiobookshelf.app.core

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.util.Log
import com.audiobookshelf.app.device.DeviceManager
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/**
 * The bytes of an EPUB, for the core's read-aloud. A book is opened once, read in pieces and released:
 *  - `book.open {localLibraryItemId} | {libraryItemId, serverConnectionConfigId} -> {size, handle}`: the book is written to a file
 *    in the cache (never held whole in memory: a 113 MB book once ran the app out of memory);
 *  - `book.read {handle, offset, length} -> {base64}`: at most [PIECE_BYTES] per call, never past the end of the book;
 *  - `book.release {handle}`: the file is deleted.
 * The core names the server by its connection id only. The access token is read here, from the device data, and is never sent to
 * the core. A server that answers 401 is reported as "unauthorized": the core refreshes the login (api.js) and asks again.
 * This connector does no token refresh of its own.
 */
class BookConnector(private val context: Context) : Connector {
  private val handles = ConcurrentHashMap<String, File>()

  override fun call(method: String, args: JSONObject, reply: (Boolean, String) -> Unit) {
    when (method) {
      "open" -> thread {
        try {
          val handle = UUID.randomUUID().toString()
          val file = File(context.cacheDir, "book-$handle.epub")
          try {
            if (args.has("localLibraryItemId")) copyLocal(context, args.getString("localLibraryItemId"), file)
            else {
              val config = serverOf(args)
              copyFromServer(config.address, config.token, libraryItemEndpoint(args.getString("libraryItemId")), file)
            }
          } catch (e: Exception) {
            file.delete()
            throw e
          }
          handles[handle] = file
          reply(true, JSONObject().put("size", file.length()).put("handle", handle).toString())
        } catch (e: BookUnauthorized) {
          reply(false, "unauthorized")
        } catch (e: Exception) {
          Log.e(TAG, "Could not open the book", e)
          reply(false, e.message ?: "Could not open the book")
        }
      }
      "read" -> thread {
        try {
          val file = handles[args.getString("handle")] ?: throw IllegalStateException("No such book handle")
          val bytes = readPiece(file, args.getLong("offset"), args.getLong("length"))
          reply(true, JSONObject().put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP)).toString())
        } catch (e: Exception) {
          Log.e(TAG, "Could not read a piece of the book", e)
          reply(false, e.message ?: "Could not read the book")
        }
      }
      "release" -> {
        handles.remove(args.optString("handle"))?.delete()
        reply(true, "")
      }
      else -> reply(false, "unknown book.$method")
    }
  }

  companion object {
    private const val TAG = "BookConnector"
    /** The most one read returns (the base64 of it is about 700 KB) */
    const val PIECE_BYTES = 512 * 1024
    private val http = OkHttpClient()
    private val libraryItemId = Regex("[A-Za-z0-9_-]+")

    /** How many bytes a read returns: the request capped at [PIECE_BYTES] and at the end of the book. Never negative. */
    fun pieceLength(requested: Long, offset: Long, size: Long): Int {
      require(offset in 0..size) { "The offset is outside the book" }
      val wanted = requested.coerceIn(0L, PIECE_BYTES.toLong())
      return minOf(wanted, size - offset).toInt()
    }

    /** One piece of the book in [file], read from [offset] (bounded by [pieceLength]) */
    fun readPiece(file: File, offset: Long, requested: Long): ByteArray {
      RandomAccessFile(file, "r").use { f ->
        val bytes = ByteArray(pieceLength(requested, offset, f.length()))
        f.seek(offset)
        f.readFully(bytes)
        return bytes
      }
    }

    /** Writes the downloaded EPUB with [libraryItemId]'s local copy to [target], as a stream (never held whole) */
    fun copyLocal(context: Context, localLibraryItemId: String, target: File) {
      val item = DeviceManager.dbManager.getLocalLibraryItem(localLibraryItemId) ?: throw IllegalStateException("The downloaded book is gone")
      val epub = item.localFiles.firstOrNull { it.mimeType == "application/epub+zip" } ?: throw IllegalStateException("The downloaded EPUB is gone")
      context.contentResolver.openInputStream(Uri.parse(epub.contentUrl))?.use { source -> target.outputStream().use { source.copyTo(it) } }
        ?: throw IllegalStateException("Could not open the downloaded EPUB")
    }

    /** The server connection the core named, from the device data (null when the device has no such connection) */
    private fun serverOf(args: JSONObject) =
      DeviceManager.getServerConnectionConfig(args.optString("serverConnectionConfigId"))
        ?: throw IllegalStateException("No server connection")

    /** The file of a server library item, the way the reader asks for it. The id is checked: it becomes part of a URL. */
    fun libraryItemEndpoint(id: String): String {
      require(libraryItemId.matches(id)) { "Not a library item id" }
      return "/api/items/$id/ebook"
    }

    /**
     * Streams the book from [endpoint] on [address] to [target] with [token]. A 401 throws [BookUnauthorized] and is not
     * retried here (the core refreshes the login; the headless path refreshes before it calls this).
     */
    fun copyFromServer(address: String, token: String, endpoint: String, target: File) {
      val request = Request.Builder().url("$address$endpoint").addHeader("Authorization", "Bearer $token").build()
      http.newCall(request).execute().use { response ->
        if (response.code == 401) throw BookUnauthorized()
        if (!response.isSuccessful) throw IllegalStateException("The server answered ${response.code}")
        val body = response.body ?: throw IllegalStateException("The server sent no book")
        body.byteStream().use { source -> target.outputStream().use { source.copyTo(it) } }
      }
    }
  }
}

/** The server answered 401: the login needs refreshing, which the core does */
class BookUnauthorized : IllegalStateException("The server answered 401")

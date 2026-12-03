/**
 * Reads a book's file (an EPUB) through native's `book` connector and reassembles the bytes in the core. Native holds the file
 * and the server token; the core names what to read by ids only (`localLibraryItemId`, or `libraryItemId` with
 * `serverConnectionConfigId`) and never sees a token.
 *
 * `readBook(args) -> Uint8Array`. Pieces are asked for at most BOOK_PIECE_BYTES each, so a 113 MB book never travels in one
 * message. A server that answers "unauthorized" gets one refresh of the login through api.js (refreshAuthTokens) and one more
 * try. The book is released in every case.
 */
export const BOOK_PIECE_BYTES = 512 * 1024

export function bookModule(bridge, { api }) {
  async function open(args) {
    try {
      return await bridge.call('book', 'open', args)
    } catch (e) {
      if (e.message !== 'unauthorized' || !args.serverConnectionConfigId) throw e
      const refreshed = await api.refreshAuthTokens({ serverConnectionConfigId: args.serverConnectionConfigId })
      if (refreshed.result !== 'success') throw new Error('Authentication failed - login again')
      return bridge.call('book', 'open', args)
    }
  }

  async function readBook(args) {
    const { size, handle } = await open(args)
    const bytes = new Uint8Array(size)
    try {
      for (let offset = 0; offset < size; ) {
        const length = Math.min(BOOK_PIECE_BYTES, size - offset)
        const { base64 } = await bridge.call('book', 'read', { handle, offset, length })
        const piece = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
        if (piece.length !== length) throw new Error('The book ended early at ' + offset)
        bytes.set(piece, offset)
        offset += piece.length
      }
    } finally {
      await bridge.call('book', 'release', { handle }).catch(() => {})
    }
    return bytes
  }

  return { readBook }
}

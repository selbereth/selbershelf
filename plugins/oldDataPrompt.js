/**
 * Asks the user about the old iOS data (the Realm file and download folders left by the store move) and acts on the answer. The
 * rules for what is old are in the core (utils/core/modules/oldData.js); this only shows what the core found and passes the answer
 * back. Plain JS so Node can test it (utils/core/oldDataPrompt.test.js).
 *
 *   runOldDataPrompt({ callCore, confirm, alert, getString, bytesPretty, fromSettings })
 *     confirm({title, message, okButtonTitle, cancelButtonTitle}) -> true when the user chose Delete
 *     alert({title, message})
 * Startup (fromSettings false): asks only when there is something to delete and the user has not declined before.
 * Settings (fromSettings true): asks even after a decline, and says so when there is nothing to delete.
 * Resolves with {asked, deleted, declined, result}.
 */
export const DELETE_TIMEOUT_MS = 120000

export async function runOldDataPrompt({ callCore, confirm, alert, getString, bytesPretty, fromSettings = false, log = console.log }) {
  const out = { asked: false, deleted: false, declined: false, result: null }
  let check
  try {
    check = await callCore('oldData.check', { fromSettings })
  } catch (e) {
    log('[oldData] check failed: ' + e)
    return out
  }
  if (!check || !check.offer || !Array.isArray(check.items) || !check.items.length) {
    if (fromSettings) await alert({ title: getString('HeaderOldIosData'), message: getString('MessageOldIosDataNone') })
    return out
  }
  out.asked = true
  const size = bytesPretty(check.totalBytes || 0)
  const yes = await confirm({
    title: getString('HeaderOldIosData'),
    message: getString('MessageOldIosDataPrompt', [String(check.downloadCount || 0), size]),
    okButtonTitle: getString('ButtonDelete'),
    cancelButtonTitle: getString('ButtonKeepOldIosData')
  })
  if (!yes) {
    out.declined = true
    try {
      await callCore('oldData.decline', {})
    } catch (e) {
      log('[oldData] decline not saved: ' + e)
    }
    return out
  }
  try {
    out.result = await callCore('oldData.delete', { names: check.items.map((i) => i.name) }, DELETE_TIMEOUT_MS)
  } catch (e) {
    log('[oldData] delete failed: ' + e)
    await alert({ title: getString('HeaderOldIosData'), message: getString('MessageOldIosDataFailed') })
    return out
  }
  const r = out.result || {}
  const freed = bytesPretty(r.freedBytes || 0)
  out.deleted = (r.removed || []).length > 0
  if (r.complete) {
    await alert({ title: getString('HeaderOldIosData'), message: getString('MessageOldIosDataDeleted', [freed]) })
  } else {
    const left = (r.failed || []).length + (r.skipped || []).length
    await alert({ title: getString('HeaderOldIosData'), message: getString('MessageOldIosDataPartial', [freed, String(left)]) })
  }
  return out
}

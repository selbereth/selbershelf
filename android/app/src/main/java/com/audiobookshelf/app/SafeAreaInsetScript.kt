package com.audiobookshelf.app

/**
 * Builds the JS that publishes the system-bar insets as CSS variables on the document root.
 *
 * evaluateJavascript can run before the page has a document element (the view is still on about:blank or the parser has not
 * created <html> yet). The unguarded script then threw "Cannot read properties of null (reading 'style')". This script does
 * nothing until the root exists and then applies once the DOM is ready.
 */
object SafeAreaInsetScript {
  fun build(left: Int, top: Int, right: Int, bottom: Int): String = """
    (function applySafeAreaInsets() {
      var root = document.documentElement;
      if (!root) {
        document.addEventListener('DOMContentLoaded', applySafeAreaInsets, { once: true });
        return;
      }
      root.style.setProperty('--safe-area-inset-top', '${top}px');
      root.style.setProperty('--safe-area-inset-bottom', '${bottom}px');
      root.style.setProperty('--safe-area-inset-left', '${left}px');
      root.style.setProperty('--safe-area-inset-right', '${right}px');
    })();
  """.trimIndent()
}

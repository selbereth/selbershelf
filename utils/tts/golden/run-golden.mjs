// Golden characterization test for the read-aloud sentence extraction (utils/core/modules/ttsSentences.js).
// It runs the real ttsSentences.js on the real epubjs in headless Chrome, over the fixture EPUBs in ./fixtures, and compares
// everything it yields (sentence text, cfi, spine, paragraph, ids, atStart, history) with ./golden.json.
//
// Run:            npm run test:golden
// Re-generate:    npm run test:golden -- --update     (only when a change of output is intended; review the diff of golden.json)
// Chrome:         set CHROME_BIN to the binary if it is not found (macOS: /Applications/Google Chrome.app, Linux: google-chrome or chromium).
//                 Nothing is installed: no Node DOM, no puppeteer. Node only bundles the page with esbuild (already a dev dependency).
// Fixtures:       node utils/tts/golden/make-fixtures.mjs regenerates fixtures/*.epub (jszip).
import { build } from 'esbuild'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { isDeepStrictEqual } from 'util'

const dir = dirname(fileURLToPath(import.meta.url))
const update = process.argv.includes('--update')
const golden = join(dir, 'golden.json')

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || null
}

function firstDifferences(expected, actual, path = '', out = []) {
  if (out.length >= 10 || isDeepStrictEqual(expected, actual)) return out
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object' && Array.isArray(expected) === Array.isArray(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)])
    for (const k of keys) firstDifferences(expected[k], actual[k], `${path}.${k}`, out)
    return out
  }
  out.push(`${path || '(root)'}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`)
  return out
}

const chrome = findChrome()
if (!chrome) {
  console.error('golden: Chrome not found. Set CHROME_BIN to a Chrome or Chromium binary.')
  process.exit(1)
}

const work = mkdtempSync(join(tmpdir(), 'golden-'))
await build({
  entryPoints: [join(dir, 'golden-entry.mjs')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome100',
  loader: { '.epub': 'base64' },
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  outfile: join(work, 'bundle.js'),
  logLevel: 'error'
})
const page = join(work, 'index.html')
writeFileSync(page, '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script src="bundle.js"></script></body></html>')

// --dump-dom prints the DOM after the page's scripts ran (virtual time lets the async epub work finish)
const html = execFileSync(chrome, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--allow-file-access-from-files',
  '--no-first-run',
  `--user-data-dir=${join(work, 'profile')}`,
  '--virtual-time-budget=120000',
  '--dump-dom',
  pathToFileURL(page).href
], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 300000, stdio: ['ignore', 'pipe', 'inherit'] })

const match = html.match(/<script id="golden-out" type="application\/json">([\s\S]*?)<\/script>/)
if (!match) {
  console.error('golden: the page did not write its result (no #golden-out). Output starts with:\n' + html.slice(0, 500))
  process.exit(1)
}
const payload = JSON.parse(match[1])
if (!payload.ok) {
  console.error('golden: the run threw:\n' + payload.error)
  process.exit(1)
}
const actual = payload.result

if (update || !existsSync(golden)) {
  writeFileSync(golden, JSON.stringify(actual, null, 2) + '\n')
  const count = (o) => Object.values(o).reduce((n, v) => n + (typeof v === 'object' && v && !Array.isArray(v) ? count(v) : Array.isArray(v) ? v.length : 0), 0)
  console.log(`golden: wrote ${golden} (${count(actual)} records)`)
  process.exit(0)
}

const expected = JSON.parse(readFileSync(golden, 'utf8'))
if (isDeepStrictEqual(expected, actual)) {
  console.log('golden: sentence extraction matches golden.json')
  process.exit(0)
}
console.error('golden: output differs from golden.json (first differences):')
for (const line of firstDifferences(expected, actual)) console.error('  ' + line)
process.exit(1)

// Golden test for the iOS core: runs the shipped iOS ebook bundle (dist/core-ios/ebook-bundle.js, from `npm run build:core-ios`)
// with no DOM, over the same fixture EPUBs as run-golden.mjs, and compares every record with ./golden.json (exact, deep equal).
// The bundle is evaluated in plain node (vm, a bare global: no document, no atob, no DOMParser) and, with --jsc, in JavaScriptCore
// (the jsc shell; JSC_BIN overrides the binary). JavaScriptCore is what the iOS app runs.
//
// Run:            npm run test:golden-ios
//                 npm run test:golden-ios -- --jsc      (JavaScriptCore shell)
//                 npm run test:golden-ios -- --time     (also prints time and memory of the long fixture, in node)
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import vm from 'vm'
import { isDeepStrictEqual } from 'util'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const here = join(root, 'utils', 'tts', 'golden')
const bundlePath = join(root, 'dist', 'core-ios', 'ebook-bundle.js')
const casesPath = join(here, 'ios', 'cases.js')
const fixturesDir = join(here, 'fixtures')
const golden = JSON.parse(readFileSync(join(here, 'golden.json'), 'utf8'))
const useJsc = process.argv.includes('--jsc')
const timing = process.argv.includes('--time')

if (!existsSync(bundlePath)) {
  console.error('golden-ios: ' + bundlePath + ' is missing. Run npm run build:core-ios first.')
  process.exit(1)
}

// The fixtures as base64, as the golden page gets them
const fixtures = {}
for (const file of readdirSync(fixturesDir).filter((f) => f.endsWith('.epub')).sort()) {
  fixtures[file.replace(/\.epub$/, '')] = readFileSync(join(fixturesDir, file)).toString('base64')
}

const bundle = readFileSync(bundlePath, 'utf8')
const cases = readFileSync(casesPath, 'utf8')

async function runInNode() {
  const logs = []
  const ctx = vm.createContext({ console: { log: (...a) => logs.push(a.join(' ')), warn: () => {}, error: (...a) => logs.push('ERROR ' + a.join(' ')) }, setTimeout, clearTimeout })
  vm.runInContext(bundle, ctx, { filename: 'ebook-bundle.js' })
  ctx.__FIXTURES = fixtures
  return vm.runInContext(cases + '\n;runCases()', ctx, { filename: 'cases.js' })
}

function runInJsc() {
  const jsc = process.env.JSC_BIN || '/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc'
  const work = mkdtempSync(join(tmpdir(), 'golden-ios-'))
  const script = join(work, 'run.js')
  writeFileSync(script, [
    'var __FIXTURES = ' + JSON.stringify(fixtures) + ';',
    // The jsc shell has atob; the iOS core has none, so it is taken away and the bundle must bring its own
    'if (typeof atob === "function") atob = undefined;',
    bundle,
    cases,
    'runCases().then(function (r) { print("GOLDEN-IOS " + JSON.stringify(r)); }, function (e) { print("GOLDEN-IOS-ERROR " + (e && e.stack || e)); });'
  ].join('\n'))
  const out = execFileSync(jsc, [script], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
  const line = out.split('\n').find((l) => l.startsWith('GOLDEN-IOS'))
  if (!line) throw new Error('JavaScriptCore printed no result: ' + out.slice(0, 500))
  if (line.startsWith('GOLDEN-IOS-ERROR')) throw new Error(line)
  return JSON.parse(line.slice('GOLDEN-IOS '.length))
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

const started = Date.now()
// The node vm's objects come from another realm (their prototypes differ), so the result is compared as JSON, as the jsc output is
const actual = JSON.parse(JSON.stringify(useJsc ? runInJsc() : await runInNode()))
const ms = Date.now() - started
const engine = useJsc ? 'JavaScriptCore (jsc)' : 'node vm'
if (timing) {
  const mem = process.memoryUsage()
  console.log(`golden-ios: ${engine}, all fixtures in ${ms} ms, rss ${Math.round(mem.rss / 1e6)} MB, heap used ${Math.round(mem.heapUsed / 1e6)} MB`)
}
if (isDeepStrictEqual(golden, actual)) {
  console.log(`golden-ios: ${engine} output matches golden.json (${Object.keys(golden).join(', ')})`)
  process.exit(0)
}
console.error(`golden-ios: ${engine} output differs from golden.json (first differences):`)
for (const fixture of Object.keys(golden)) {
  for (const line of firstDifferences(golden[fixture], actual?.[fixture] ?? {}, fixture)) console.error('  ' + line)
}
process.exit(1)

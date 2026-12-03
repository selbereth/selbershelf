// Ownership guard (`npm run test:js`, in CI). The JS core (utils/core) is the only owner of logic and state.
// Code outside it (screens, store, plugins, utils, Android and iOS native) only reports facts and runs commands,
// so it must not save or sync progress or sessions on its own. This test scans those sources for the patterns below.
//
// Existing hits are listed in utils/ownership-allowlist.json (file, pattern, count, reason). The count must match exactly:
// a new hit fails the test, and so does a listed hit that is gone, so the list only shrinks. Move code into the core
// (or delete it) and then lower or remove its entry.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { execFileSync } from 'child_process'

const ROOT = process.cwd() // npm scripts run from the repo root, as the other tests do

// Each pattern is tested line by line.
const PATTERNS = {
  'progress-write': {
    re: /\b(patch|post|put|delete)\w*\(\s*[`'"]\/api\/me\/progress/i,
    why: 'writes server media progress (PATCH, POST, PUT or DELETE to /api/me/progress)'
  },
  'session-write': {
    re: /\b(patch|post|put|delete)\w*\(\s*[`'"]\/api\/session/i,
    why: 'writes a playback session (/api/session)'
  },
  'auth-refresh': {
    re: /(url:|\.post\(|post\()[^)]*\/auth\/refresh/,
    why: 'refreshes the login (POST /auth/refresh) outside the core'
  },
  'local-progress': {
    re: /\b(updateLocalEbookProgress|saveLocalMediaProgress)\b/,
    why: 'writes local progress through the native database, outside the core'
  },
  'save-ebook-progress': {
    re: /\bsaveEbookProgress\b/,
    why: 'the shared save helper of the readers, outside the core'
  }
}

// Non-core sources. Generated bundles, Pods and test code are never scanned.
const SCAN_DIRS = ['components', 'pages', 'layouts', 'store', 'plugins', 'utils', 'middleware', 'mixins', 'objects', 'android/app/src/main/java', 'ios/App/App']
const SOURCE_EXT = /\.(js|vue|ts|kt|swift)$/
const SKIP = (rel) =>
  rel.startsWith('utils/core/') || // the core itself
  /\.test\.js$/.test(rel) || /Test\.kt$/.test(rel) || // tests
  rel.includes('test-stubs/') ||
  rel.includes('/Pods/') || rel.includes('node_modules/') || rel.endsWith('/bundle.js') // generated

// Tracked files plus new files that are not ignored. Generated and copied output (ios/App/App/public, the Android assets) is
// ignored by git, so it is never scanned.
function listSources() {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: ROOT, maxBuffer: 1 << 26 })
  return out.toString().split('\0').filter((rel) => rel && existsSync(join(ROOT, rel)) && SCAN_DIRS.some((d) => rel.startsWith(d + '/')) && SOURCE_EXT.test(rel))
}

// Returns Map of "file|pattern" -> { count, lines: ["12: text", ...] }
function scan() {
  const hits = new Map()
  for (const rel of listSources()) {
    if (SKIP(rel)) continue
    const lines = readFileSync(join(ROOT, rel), 'utf8').split('\n')
    lines.forEach((text, i) => {
      for (const [name, { re }] of Object.entries(PATTERNS)) {
        if (!re.test(text)) continue
        const key = `${rel}|${name}`
        if (!hits.has(key)) hits.set(key, { count: 0, lines: [] })
        const hit = hits.get(key)
        hit.count++
        hit.lines.push(`${i + 1}: ${text.trim().slice(0, 160)}`)
      }
    })
  }
  return hits
}

const allowlist = JSON.parse(readFileSync(join(ROOT, 'utils/ownership-allowlist.json'), 'utf8'))
const allowed = new Map()
for (const entry of allowlist) {
  const key = `${entry.file}|${entry.pattern}`
  if (!PATTERNS[entry.pattern]) throw new Error(`allowlist: unknown pattern "${entry.pattern}" for ${entry.file}`)
  if (!Number.isInteger(entry.count) || entry.count < 1) throw new Error(`allowlist: count must be a positive integer for ${key}`)
  if (!entry.reason || entry.reason.trim().length < 10) throw new Error(`allowlist: every entry needs a reason (${key})`)
  if (allowed.has(key)) throw new Error(`allowlist: duplicate entry for ${key}`)
  allowed.set(key, entry)
}

const hits = scan()
const failures = []

for (const [key, hit] of hits) {
  const entry = allowed.get(key)
  const [file, name] = key.split('|')
  if (!entry) {
    failures.push(`NEW ${PATTERNS[name].why}\n  ${file} [${name}]\n    ${hit.lines.join('\n    ')}`)
  } else if (entry.count !== hit.count) {
    failures.push(`COUNT CHANGED ${file} [${name}]: allowlist says ${entry.count}, found ${hit.count}. Update or remove the entry.\n    ${hit.lines.join('\n    ')}`)
  }
}
for (const [key, entry] of allowed) {
  if (!hits.has(key)) failures.push(`GONE ${key}: no longer found. Remove this entry from utils/ownership-allowlist.json (the list only shrinks).`)
}

if (failures.length) {
  throw new Error(`ownership guard: ${failures.length} problem(s). Logic and state belong in utils/core.\n\n${failures.join('\n\n')}`)
}
console.log(`ownership guard ok: ${hits.size} allowlisted hit group(s), ${[...hits.values()].reduce((n, h) => n + h.count, 0)} line(s)`)

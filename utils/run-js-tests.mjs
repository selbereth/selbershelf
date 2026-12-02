// Runs the regression tests of utils/*.test.js and utils/tts/*.test.js in Node. `npm run test:js`
// The test files import the real modules. The Nuxt alias '@/plugins/capacitor' and the epubjs package are redirected to stubs in
// utils/tts/test-stubs, so the read-aloud session can be loaded without a device.
import { build } from 'esbuild'
import { readdirSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { spawnSync } from 'child_process'

const dir = dirname(fileURLToPath(import.meta.url))
const stubs = join(dir, 'tts', 'test-stubs')
const out = mkdtempSync(join(tmpdir(), 'js-tests-'))

const stubPlugin = {
  name: 'test-stubs',
  setup(b) {
    b.onResolve({ filter: /^@\/plugins\/capacitor$/ }, () => ({ path: resolve(stubs, 'capacitor.js') }))
    b.onResolve({ filter: /^epubjs$/ }, () => ({ path: resolve(stubs, 'epubjs.js') }))
    // Capacitor packages the store and the screens' HTTP code import (store/user.js, plugins/nativeHttp.js)
    b.onResolve({ filter: /^@capacitor\/(core|browser)$/ }, () => ({ path: resolve(stubs, 'capacitor-packages.js') }))
    // Nuxt's '@/utils/...' points at the repo's utils folder (plugins/autoDelete.js imports it)
    b.onResolve({ filter: /^@\/utils\// }, (args) => ({ path: resolve(dir, args.path.slice('@/utils/'.length)) + '.js' }))
  }
}

const files = [join(dir), join(dir, 'tts')].flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.test.js')).map((f) => join(d, f)))
let failed = false
for (const path of files) {
  const name = path.slice(dir.length + 1)
  const outfile = join(out, name.replace(/[\/]/g, '_').replace(/\.js$/, '.mjs'))
  await build({ entryPoints: [path], bundle: true, platform: 'node', format: 'esm', target: 'node18', outfile, plugins: [stubPlugin], logLevel: 'error' })
  console.log('--- ' + name)
  const r = spawnSync('node', [outfile], { stdio: 'inherit' })
  if (r.status !== 0) {
    failed = true
    console.log('FAILED: ' + name)
  }
}
process.exit(failed ? 1 : 0)

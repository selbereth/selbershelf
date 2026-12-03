// Writes a long EPUB for the read-aloud end-to-end test on an emulator: eight chapters of made-up prose, about 35,000 characters.
// The debug fake speech engine (AndroidSpeech in SpeechEngine.kt) speaks a sentence in len * 45 / rate ms (at least 400 ms), so this
// book is about 27 minutes at speed 1.0. The check that the book is long enough is at the end of this file.
// Run with `node utils/tts/golden/make-long-fixture.mjs [outFile]` (default: utils/tts/golden/e2e/long-read-aloud.epub, uses jszip).
// The text is generated from word lists with a fixed seed, so the same run always writes the same bytes.
import JSZip from 'jszip'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const outFile = process.argv[2] || join(here, 'e2e', 'long-read-aloud.epub')
const XHTML_NS = 'xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"'
const FAKE_MS_PER_CHAR = 45 // AndroidSpeech fake engine: text.length * 45 / rate
const FAKE_MIN_MS = 400
const TARGET_MINUTES = 20

// Small deterministic PRNG (mulberry32), so the text never changes between runs
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = rng(20261202)
const pick = (list) => list[Math.floor(rand() * list.length)]

const subjects = ['the miller', 'the schoolmistress', 'a boatman', 'the old clockmaker', 'the girl from the orchard', 'the surveyor', 'a tired courier', 'the baker', 'the lamplighter', 'a stranger in grey']
const verbs = ['carried', 'counted', 'mended', 'watched', 'followed', 'described', 'forgot', 'measured', 'returned', 'sketched']
const objects = ['the copper kettle', 'a letter sealed in green wax', 'the map of the flooded road', 'three crates of pears', 'the ledger of debts', 'a lantern with a cracked pane', 'the key to the upper gate', 'a basket of wet linen']
const places = ['by the canal', 'under the chestnut trees', 'at the bottom of the hill', 'beside the stone bridge', 'in the back room of the inn', 'along the railway cutting', 'near the salt marsh', 'outside the chapel door']
const times = ['before the bells rang noon', 'as the fog lifted off the water', 'while the market was still closing', 'on the second morning of the thaw', 'just after the last train had gone', 'when the rain stopped at dusk']
const feelings = ['nobody in the village could say why', 'it seemed to matter more than anyone admitted', 'the weather did not help anyone', 'the story changed each time it was told', 'it was the first quiet day in a month', 'the accounts never quite agreed']
const connectors = ['and', 'but', 'so', 'then', 'while', 'until']

function sentence() {
  const parts = [`${pick(subjects)} ${pick(verbs)} ${pick(objects)} ${pick(places)}`]
  if (rand() < 0.6) parts.push(`${pick(connectors)} ${pick(subjects)} ${pick(verbs)} ${pick(objects)}`)
  if (rand() < 0.5) parts.push(pick(times))
  if (rand() < 0.3) parts.push(pick(feelings))
  const text = parts.join(', ')
  return text.charAt(0).toUpperCase() + text.slice(1) + '.'
}

// A paragraph of four to seven sentences
function paragraph() {
  const n = 4 + Math.floor(rand() * 4)
  return Array.from({ length: n }, sentence).join(' ')
}

const chapterTitles = ['The Mill Road', 'Letters from the Lower Town', 'What the Ledger Said', 'The Night of the Thaw', 'Keys and Lanterns', 'The Clockmaker Speaks', 'Water Under the Bridge', 'The Last Train']

function chapterXhtml(index, title) {
  // Enough paragraphs for the chapter to reach its share of the target length
  const paragraphs = []
  for (let i = 0; i < 6; i++) paragraphs.push(`<p>${paragraph()}</p>`)
  return `<?xml version="1.0" encoding="utf-8"?>
<html ${XHTML_NS}>
<head><title>${title}</title></head>
<body>
<h1>Chapter ${index + 1}: ${title}</h1>
${paragraphs.join('\n')}
</body>
</html>
`
}

const chapters = chapterTitles.map((title, i) => ({ href: `chapter${i + 1}.xhtml`, title: `${i + 1}. ${title}`, xhtml: chapterXhtml(i, title) }))

function opfAndNav(title, items) {
  const manifest = items.map((it, i) => `<item id="c${i}" href="${it.href}" media-type="application/xhtml+xml"/>`).join('\n    ')
  const spine = items.map((_, i) => `<itemref idref="c${i}"/>`).join('\n    ')
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">urn:e2e:long-read-aloud</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${manifest}
  </manifest>
  <spine>
    ${spine}
  </spine>
</package>
`
  const nav = `<?xml version="1.0" encoding="utf-8"?>
<html ${XHTML_NS}>
<head><title>Contents</title></head>
<body><nav epub:type="toc"><ol>${items.map((it) => `<li><a href="${it.href}">${it.title}</a></li>`).join('')}</ol></nav></body>
</html>
`
  return { opf, nav }
}

async function build(file) {
  const title = 'The Long Fixture'
  const { opf, nav } = opfAndNav(title, chapters)
  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' })
  zip.file('META-INF/container.xml', container)
  zip.file('OEBPS/content.opf', opf)
  zip.file('OEBPS/nav.xhtml', nav)
  for (const it of chapters) zip.file('OEBPS/' + it.href, it.xhtml)
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', mimeType: 'application/epub+zip' })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, buffer)
  return buffer.length
}

// The speech time the fake engine needs for the whole book at speed 1.0, from the text in the chapters (the <p> bodies)
function fakeSpeechMinutes() {
  let ms = 0
  for (const it of chapters) {
    const paragraphs = [...it.xhtml.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1])
    for (const p of paragraphs) for (const s of p.split(/(?<=\.)\s+/)) ms += Math.max(FAKE_MIN_MS, s.length * FAKE_MS_PER_CHAR)
  }
  return ms / 60000
}

const bytes = await build(outFile)
const minutes = fakeSpeechMinutes()
console.log(`wrote ${outFile} (${bytes} bytes, ${chapters.length} chapters, about ${minutes.toFixed(1)} minutes with the fake engine at speed 1.0)`)
if (minutes < TARGET_MINUTES) {
  console.error(`too short: the fake engine would speak it in ${minutes.toFixed(1)} minutes, the target is ${TARGET_MINUTES}`)
  process.exit(1)
}

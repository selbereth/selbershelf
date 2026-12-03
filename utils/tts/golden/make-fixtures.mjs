// Writes the golden fixture EPUBs in ./fixtures. The text is made up for these tests.
// Run with `node utils/tts/golden/make-fixtures.mjs` (uses jszip, which epubjs depends on). Only needed when a fixture changes.
import JSZip from 'jszip'
import { writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const XHTML_NS = 'xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"'

function page(title, body) {
  return `<?xml version="1.0" encoding="utf-8"?>
<html ${XHTML_NS}>
<head><title>${title}</title></head>
<body>
${body}
</body>
</html>
`
}

function epub(title, language, items) {
  const manifest = items.map((it, i) => `<item id="c${i}" href="${it.href}" media-type="application/xhtml+xml"/>`).join('\n    ')
  const spine = items.map((_, i) => `<itemref idref="c${i}"/>`).join('\n    ')
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">urn:golden:${title.replace(/\W+/g, '-').toLowerCase()}</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:language>${language}</dc:language>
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
  const nav = page('Contents', '<nav epub:type="toc"><ol>' + items.map((it) => `<li><a href="${it.href}">${it.title}</a></li>`).join('') + '</ol></nav>')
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
  for (const it of items) zip.file('OEBPS/' + it.href, it.xhtml)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', mimeType: 'application/epub+zip' })
}

// A sentence well over MAX_SENTENCE_LENGTH (1000) with commas and semicolons to split on
const longClauses = []
for (let i = 1; i <= 60; i++) longClauses.push(`the river bent past mill number ${i}, and the wheels turned slowly`)
const veryLong = longClauses.join('; ') + ', and nobody in the village said a word about it until the evening.'

const structure = [
  {
    title: 'Nested and skipped',
    href: 'chapter1.xhtml',
    xhtml: page('Nested and skipped', `
<h1>Chapter One</h1>
<p>The <em>old <span class="x">lighthouse</span></em> stood alone<a href="#n1" epub:type="noteref">1</a>. It had been <strong>painted <em>white</em></strong> twice.</p>
<p>Line one<br/>line two has no full stop<br/>and ends here.</p>
<div style="display: none">This div is hidden and must not be read.</div>
<p hidden="hidden">A hidden paragraph that must not be read.</p>
<p aria-hidden="true">An aria-hidden paragraph that must not be read.</p>
<script>var sneaky = "This script text must not be read.";</script>
<style>p { color: red; }</style>
<p>Before the figure.<svg><text>Text inside svg is skipped.</text></svg> After the figure.</p>
<p><ruby>漢字<rt>かんじ</rt></ruby>は難しい。Ruby text is skipped.</p>
<p>The ship was late<span epub:type="pagebreak" id="pb2" title="2"/> and the captain was angry.</p>
<ul><li>First item<ul><li>Nested item one.</li></ul> tail after the nested list.</li><li>Second item.</li></ul>
<aside epub:type="footnote" id="n1"><p>This footnote is skipped by default.</p></aside>
<aside epub:type="sidebar"><p>A sidebar is not a footnote and is read.</p></aside>
<p>Mr. Jones met Dr. Watson at 5 p.m. on Jan. 3rd, which was odd.</p>
<p>Wait... what happened?! Nobody knew; they were all surprised.</p>
`)
  },
  {
    title: 'Bare text and a long sentence',
    href: 'chapter2.xhtml',
    xhtml: page('Bare text and a long sentence', `
<section>
  Text directly in a section is read too. It has two sentences.
  <div>A div with words in it</div>
  Text after the div continues here.
</section>
<p>${veryLong}</p>
<p>After the long one, a short line.</p>
<p>   </p>
<p>&#160;</p>
<p>Last words of the second chapter.</p>
`)
  },
  {
    title: 'Empty chapter',
    href: 'chapter3.xhtml',
    xhtml: page('Empty chapter', `<div style="display:none"><p>Only hidden text here.</p></div>`)
  },
  {
    title: 'Last chapter',
    href: 'chapter4.xhtml',
    xhtml: page('Last chapter', `
<h2>Epilogue</h2>
<p>The end. A new paragraph follows.</p>
<p>Fin&#8230; really the end.</p>
`)
  }
]

// Non-English punctuation and a language tag, so Intl.Segmenter runs with the book's language
const intl = [
  {
    title: 'Cafe',
    href: 'fr1.xhtml',
    xhtml: page('Cafe', `
<p>«&#160;Bonjour&#160;!&#160;» dit-il. Comment ça va ? Très bien, merci.</p>
<p>Il pleuvait depuis lundi&#8230; Personne ne sortait.</p>
<blockquote><p>« Qu’est-ce que c’est ? » demanda-t-elle.</p></blockquote>
`)
  },
  {
    title: 'Chapitre deux',
    href: 'fr2.xhtml',
    xhtml: page('Chapitre deux', `
<p>Le train partit à 7 h 30 ; personne ne l’attendait. M. Durand, lui, arriva en retard.</p>
<p>${veryLong}</p>
<p>Fin du chapitre.</p>
`)
  },
  {
    title: 'Japanese and Spanish',
    href: 'mixed.xhtml',
    xhtml: page('Japanese and Spanish', `
<p>今日は天気がいい。散歩に行きましょう！どこへ行きますか？</p>
<p>¿Dónde está la biblioteca? Está cerca; al lado del parque.</p>
`)
  }
]

writeFileSync(join(dir, 'structure.epub'), await epub('Golden structure', 'en', structure))
writeFileSync(join(dir, 'intl.epub'), await epub('Golden intl', 'fr', intl))
console.log('wrote', dir)

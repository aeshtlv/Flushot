/**
 * Checks the static site in `site/` without a browser.
 *
 * A landing page fails quietly: a link that 404s, an image with the wrong
 * dimensions, a colour pair that looks fine on the author's screen and is
 * unreadable on someone else's. None of that shows up in a screenshot, so it is
 * checked here instead.
 *
 * Usage: node scripts/verify-site.cjs
 *
 * The download buttons point at GitHub Releases, so nothing here needs the archives to
 * be present: the links are checked against `package.json` and, when `share/` is not
 * empty, against the real file names.
 */

const path = require('node:path')
const fs = require('node:fs/promises')
const { createHash } = require('node:crypto')
const { existsSync, readFileSync, readdirSync, statSync } = require('node:fs')
const sharp = require('sharp')

const ROOT = path.join(__dirname, '..')
const SITE = path.join(ROOT, 'site')

const problems = []
const notes = []

function fail(message) {
  problems.push(message)
}

// ------------------------------------------------------------------- parsing

function read(file) {
  return readFileSync(path.join(SITE, file), 'utf8')
}

/** Every href/src that points at a local file. */
function localReferences(html) {
  const refs = new Set()
  const pattern = /(?:href|src|srcset)\s*=\s*"([^"]+)"/g
  let match
  while ((match = pattern.exec(html)) !== null) {
    for (const part of match[1].split(',')) {
      const value = part.trim().split(/\s+/)[0]
      if (!value) continue
      if (/^(https?:|mailto:|tel:|data:|#)/.test(value)) continue
      refs.add(value)
    }
  }
  return [...refs]
}

/**
 * The stylesheet's colour tokens, per theme.
 *
 * `:root` holds the dark scale and `:root[data-theme="light"]` overrides it, so
 * light is dark-with-overrides — reading them separately would report the dark
 * values as the light theme's.
 */
function themeTokens(css) {
  const darkStart = css.indexOf(':root {')
  const lightStart = css.indexOf(":root[data-theme='light']")
  const lightEnd = css.indexOf('/* ------------------------------------------------------------------ reset */')
  if (darkStart < 0 || lightStart < 0 || lightEnd < 0) {
    throw new Error('styles.css: cannot find the :root blocks')
  }

  // Every custom property, colours and sizes alike: the coverage check needs the
  // full list, and the contrast check only ever looks up colour names.
  const collect = (chunk) => {
    const found = {}
    const pattern = /--([a-z0-9-]+):\s*([^;]+);/g
    let match
    while ((match = pattern.exec(chunk)) !== null) found[match[1]] = match[2].trim()
    return found
  }

  const dark = collect(css.slice(darkStart, lightStart))
  const light = { ...dark, ...collect(css.slice(lightStart, lightEnd)) }
  return { dark, light }
}

// ------------------------------------------------------------------ contrast

/**
 * Turn a colour token into `[r, g, b, a]`.
 *
 * Accepts hex and `rgb()`/`rgba()`. An alpha below 1 is kept: a token like
 * `--tint` is a translucent wash, and its contrast only means something once it
 * is composited onto the surface underneath (see `blend`).
 */
function hexToRgb(colour) {
  const rgb = colour.match(/^rgba?\(([^)]+)\)$/)
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1]
  }

  let value = colour.replace('#', '')
  if (value.length === 3) value = value.split('').map((c) => c + c).join('')
  let alpha = 1
  if (value.length === 8) {
    alpha = parseInt(value.slice(6, 8), 16) / 255
    value = value.slice(0, 6)
  }
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16)).concat(alpha)
}

function luminance(colour) {
  const channels = hexToRgb(colour)
    .slice(0, 3)
    .map((channel) => {
      const value = channel / 255
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

/**
 * Contrast between two colours, compositing any translucency.
 *
 * A translucent background is blended onto `--bg` first; a translucent
 * foreground is blended onto the (already resolved) background. Without this a
 * token like `--tint` would be compared as if it were opaque and report a ratio
 * that no pixel on the page actually has.
 */
function contrast(fg, bg, base = '#09090b') {
  const background = hexToRgb(bg)[3] < 1 ? blend(bg, base, hexToRgb(bg)[3]) : bg
  const foreground = hexToRgb(fg)[3] < 1 ? blend(fg, background, hexToRgb(fg)[3]) : fg
  const la = luminance(foreground)
  const lb = luminance(background)
  const light = Math.max(la, lb)
  const dark = Math.min(la, lb)
  return (light + 0.05) / (dark + 0.05)
}

/** Blend `fg` over `bg` with `alpha`, the way the browser will. */
function blend(fg, bg, alpha) {
  const f = hexToRgb(fg)
  const b = hexToRgb(bg)
  const mixed = f.slice(0, 3).map((channel, index) => Math.round(channel * alpha + b[index] * (1 - alpha)))
  return `#${mixed.map((c) => c.toString(16).padStart(2, '0')).join('')}`
}

// -------------------------------------------------------------------- checks

async function checkFiles() {
  const required = [
    'index.html',
    'en/index.html',
    'styles.css',
    'fonts.css',
    'app.js',
    'site.webmanifest',
    'favicon.svg',
    'favicon-32.png',
    'apple-touch-icon.png',
    'icon-512.png',
    'og-image.png',
    '404.html',
    'robots.txt',
    'privacy.html',
    'en/privacy.html',
    'metrics.js'
  ]
  for (const file of required) {
    if (!existsSync(path.join(SITE, file))) fail(`missing file: ${file}`)
  }

  // The favicon must be the logo file itself, not a copy that drifted. Both are
  // hand-editable, and a site whose tab icon differs from the app icon is the exact
  // failure this check exists to prevent.
  //
  // Compared with line endings normalised: on Windows a checkout can hand back
  // CRLF, and two files that differ only in where their lines end are still the
  // same logo. Comparing raw bytes made this check fail depending on who cloned
  // last, which trains people to ignore it.
  const logoSource = path.join(ROOT, 'logo', 'logo.svg')
  if (existsSync(logoSource)) {
    const strip = (buffer) => buffer.toString('utf8').replace(/\r\n/g, '\n')
    const a = strip(readFileSync(logoSource))
    const b = strip(readFileSync(path.join(SITE, 'favicon.svg')))
    if (a !== b) fail('site/favicon.svg differs from logo/logo.svg, so the tab icon is a stale logo')
    else notes.push('favicon.svg matches logo/logo.svg')
  }
}

async function checkReferences() {
  // A page one directory deep resolves `../styles.css` against its own directory, so the check has
  // to resolve the same way. Doing it from the site root — which is what this did while only the
  // landing page was covered — reports a false alarm for every correct relative path.
  const pages = ['index.html', '404.html', 'privacy.html', 'en/index.html', 'en/privacy.html']
  try {
    for (const page of require('./seo-pages.cjs').PAGES) {
      pages.push(`${page.slug}/index.html`, `en/${page.slug}/index.html`)
    }
  } catch {
    // No search pages yet; the rest is still checked.
  }

  for (const page of pages) {
    if (!existsSync(path.join(SITE, page))) continue
    const html = read(page)
    const base = path.dirname(page) === '.' ? '' : path.dirname(page)
    const refs = localReferences(html)
    for (const ref of refs) {
      // Drop the query and the fragment: what has to exist on disk is the file, and a fragment is
      // a heading inside it. A path that names a directory is served by its own index.html.
      const pathPart = ref.split('#')[0].split('?')[0]
      if (!pathPart) continue
      let target = path.join(SITE, base, pathPart)
      if (existsSync(target) && statSync(target).isDirectory()) target = path.join(target, 'index.html')
      if (!existsSync(target)) fail(`broken reference in ${page}: ${ref}`)
    }
    notes.push(`${page} references ${refs.length} local files, all present`)
  }

  const html = read('index.html')

  // Every <picture> WebP source must sit next to a PNG fallback with the same box.
  const pictureSources = [...html.matchAll(/<source srcset="assets\/([a-z-]+)\.webp(?:\?v=[0-9a-f]{8})?"/g)].map((m) => m[1])
  for (const name of pictureSources) {
    const webp = path.join(SITE, 'assets', `${name}.webp`)
    const png = path.join(SITE, 'assets', `${name}.png`)
    if (!existsSync(webp) || !existsSync(png)) {
      fail(`picture "${name}" is missing a WebP or PNG file`)
      continue
    }
    const a = await sharp(webp).metadata()
    const b = await sharp(png).metadata()
    if (a.width !== b.width || a.height !== b.height) {
      fail(`picture "${name}": WebP is ${a.width}×${a.height} but PNG is ${b.width}×${b.height}`)
    }
  }
  notes.push(`${pictureSources.length} <picture> blocks have matching WebP and PNG sizes`)
}

/**
 * The English page is generated from the Russian one, and generated files rot in
 * a particular way: someone edits the Russian page, forgets to rebuild, and the
 * two languages quietly stop saying the same thing. This check regenerates into
 * memory and compares, so a forgotten rebuild is a red test.
 *
 * It also holds the one rule the build cannot express on its own: apart from the
 * link back to the Russian version, which is labelled in Russian on purpose,
 * nothing on the English page may contain a Cyrillic character.
 */
async function checkEnglishPage() {
  const ENGLISH = path.join(SITE, 'en', 'index.html')
  if (!existsSync(ENGLISH)) {
    fail('missing file: en/index.html (run "node scripts/build-en-page.cjs")')
    return
  }
  const html = read('en/index.html')
  const russian = read('index.html')

  if (!/<html lang="en"/.test(html)) fail('en/index.html does not declare lang="en"')
  if (!/<link rel="canonical" href="https:\/\/flushot.ink\/en\/">/.test(html)) {
    fail('en/index.html does not point its canonical link at /en/, so the two languages compete in search')
  }
  for (const tag of ['ru', 'en', 'x-default']) {
    if (!html.includes(`hreflang="${tag}"`)) fail(`en/index.html has no hreflang="${tag}" alternate`)
    if (!russian.includes(`hreflang="${tag}"`)) fail(`index.html has no hreflang="${tag}" alternate`)
  }

  checkTagBalance(html, 'en/index.html')
  const englishH1 = [...html.matchAll(/<h1[\s>]/g)].length
  if (englishH1 !== 1) fail(`en/index.html has ${englishH1} <h1> elements, expected exactly 1`)
  const everyEnglishId = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  if (new Set(everyEnglishId).size !== everyEnglishId.length) fail('en/index.html has duplicate ids')

  // The same sections, in the same order: that is what makes the generated page
  // a translation rather than a shorter page with the same name.
  const ids = (page) => [...page.matchAll(/<(?:section|div)[^>]*\sid="([^"]+)"/g)].map((m) => m[1])
  const englishIds = ids(html)
  const russianIds = ids(russian)
  if (englishIds.join(',') !== russianIds.join(',')) {
    fail(`en/index.html has different section ids than index.html (\n    ${englishIds.join(',')}\n    ${russianIds.join(',')})`)
  }

  // Every picture comes from the English set, and that set exists.
  const description = /<meta name="description" content="([^"]+)"/.exec(html)
  if (!description) fail('en/index.html has no meta description')
  else if (/[\u0400-\u04FF]/.test(description[1])) fail('en/index.html has a Russian meta description')

  const sources = [...html.matchAll(/<source srcset="([^"?]+)\.webp(?:\?v=[0-9a-f]{8})?"/g)].map((m) => m[1])
  for (const source of sources) {
    if (!source.startsWith('../assets/en/')) {
      fail(`en/index.html shows a picture from "${source}", not from the English set`)
      continue
    }
    for (const extension of ['webp', 'png']) {
      const file = path.join(SITE, source.replace('../', '') + '.' + extension)
      if (!existsSync(file)) fail(`en/index.html references ${source}.${extension}, which does not exist`)
    }
  }
  if (sources.length === 0) fail('en/index.html has no <picture> blocks at all')
  notes.push(`en/index.html: ${sources.length} pictures from the English set`)

  // The one Russian string allowed on the page, and exactly once.
  const switchLabel = 'aria-label="Русская версия"'
  const occurrences = html.split(switchLabel).length - 1
  if (occurrences !== 1) fail(`en/index.html should label its link to the Russian page once, found ${occurrences}`)
  const withoutSwitch = html.replace(switchLabel, '')
  const left = []
  for (const [index, line] of withoutSwitch.split('\n').entries()) {
    if (/[\u0400-\u04FF]/.test(line)) left.push(`${index + 1}: ${line.trim().slice(0, 80)}`)
  }
  if (left.length > 0) {
    fail(`en/index.html still has ${left.length} line(s) of Russian:\n    ${left.slice(0, 5).join('\n    ')}`)
  } else {
    notes.push('en/index.html has no Russian left, apart from the link back to it')
  }

  // The policy page is built by the same engine, so it is checked the same way.
  const policyEnglish = read('en/privacy.html')

  // And the generated file matches what the builder would produce right now.
  const { execFileSync } = require('node:child_process')
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'build-en-page.cjs')], {
      cwd: path.join(__dirname, '..'),
      stdio: 'pipe'
    })
    if (read('en/index.html') !== html) {
      fail('en/index.html was out of date and has just been rebuilt — commit the regenerated file')
    } else {
      notes.push('en/index.html matches what scripts/build-en-page.cjs produces from index.html')
    }
    if (read('en/privacy.html') !== policyEnglish) {
      fail('en/privacy.html was out of date and has just been rebuilt — commit the regenerated file')
    } else {
      notes.push('en/privacy.html matches what scripts/build-en-page.cjs produces from privacy.html')
    }
  } catch (error) {
    const output = error.stdout ? error.stdout.toString() : ''
    fail(`scripts/build-en-page.cjs failed: ${output.trim().split('\n')[0] || error.message}`)
  }

  // The pages carry the same number of headings, links and pictures: a paragraph
  // that fell out of the table would show up here as a missing piece.
  const count = (page, pattern) => (page.match(pattern) || []).length
  for (const [name, pattern] of [
    ['<section>', /<section\b/g],
    ['<picture>', /<picture\b/g],
    ['<kbd>', /<kbd>/g],
    ['<li>', /<li\b/g]
  ]) {
    const a = count(html, pattern)
    const b = count(russian, pattern)
    if (a !== b) fail(`en/index.html has ${a} ${name} elements, index.html has ${b}`)
  }

  // The policy is prose, so the only thing that can fall out silently is a whole
  // paragraph: the counts catch that, and the Cyrillic sweep in the builder covers
  // the rest.
  for (const [name, pattern] of [
    ['<p>', /<p\b/g],
    ['<h2>', /<h2\b/g],
    ['<a>', /<a\s/g]
  ]) {
    const english = count(read('en/privacy.html'), pattern)
    const russianPolicy = count(read('privacy.html'), pattern)
    if (english !== russianPolicy) {
      fail(`en/privacy.html has ${english} ${name} elements, privacy.html has ${russianPolicy}`)
    }
  }
}

async function checkImageAttributes() {
  const html = read('index.html')
  const images = [...html.matchAll(/<img\s([^>]+)>/g)].map((m) => m[1])

  for (const attrs of images) {
    const src = /src="([^"]+)"/.exec(attrs)
    const width = /width="(\d+)"/.exec(attrs)
    const height = /height="(\d+)"/.exec(attrs)
    const alt = /alt="([^"]*)"/.exec(attrs)
    const loading = /loading="lazy"/.test(attrs)

    if (!src) {
      fail('an <img> has no src')
      continue
    }
    const name = src[1]

    // Width and height on every image: without them the page jumps as images load.
    if (!width || !height) fail(`<img src="${name}"> has no width/height, so the layout will shift`)

    // Alt text is mandatory unless the image is explicitly decorative.
    if (!alt) fail(`<img src="${name}"> has no alt attribute`)
    else if (alt[1].trim().length < 12 && !/aria-hidden/.test(attrs)) {
      fail(`<img src="${name}"> has a very short alt: "${alt[1]}"`)
    }

    const file = path.join(SITE, name)
    if (!existsSync(file)) continue
    const meta = await sharp(file).metadata()
    if (width && Number(width[1]) !== meta.width) {
      // Declared size may legitimately differ (CSS scales it down), but then it
      // must be the file's real width for correct aspect-ratio maths.
      fail(`<img src="${name}"> declares width ${width[1]} but the file is ${meta.width}px`)
    }
    if (height && Number(height[1]) !== meta.height) {
      fail(`<img src="${name}"> declares height ${height[1]} but the file is ${meta.height}px`)
    }
    if (!loading && !/fetchpriority="high"/.test(attrs)) {
      notes.push(`<img src="${name}"> loads eagerly (fine if it is above the fold)`)
    }
  }
  notes.push(`${images.length} images checked for size, alt text and lazy loading`)
}

async function checkContrast() {
  const css = read('styles.css')
  const tokens = themeTokens(css)

  // Pairs that actually appear on the page, with the size they are used at.
  // Token names match the ones in styles.css; a renamed token fails loudly here
  // rather than silently skipping the check.
  const pairs = [
    { fg: 'fg', bg: 'bg', label: 'body text on the page', min: 4.5 },
    { fg: 'fg', bg: 'bg-elev', label: 'body text on a raised panel', min: 4.5 },
    { fg: 'fg-muted', bg: 'bg', label: 'muted text on the page', min: 4.5 },
    { fg: 'fg-muted', bg: 'bg-elev', label: 'muted text on a raised panel', min: 4.5 },
    { fg: 'fg-muted', bg: 'bg-card', label: 'muted text on a card', min: 4.5 },
    { fg: 'fg-dim', bg: 'bg', label: 'eyebrows and captions on the page', min: 4.5 },
    { fg: 'fg-dim', bg: 'bg-elev', label: 'terminal chrome text', min: 4.5 },
    { fg: 'accent', bg: 'bg', label: 'accent text on the page', min: 4.5 },
    { fg: 'accent', bg: 'bg-elev', label: 'accent text on a panel', min: 4.5 },
    { fg: 'ok', bg: 'bg', label: 'check marks on the page', min: 3 },
    { fg: 'ok', bg: 'bg-elev', label: 'check marks on a panel', min: 3 },
    { fg: 'warn', bg: 'bg', label: 'warnings on the page', min: 4.5 }
  ]

  for (const theme of ['light', 'dark']) {
    const set = tokens[theme]
    const base = set.bg
    for (const pair of pairs) {
      const fg = set[pair.fg]
      const bg = set[pair.bg]
      if (!fg || !bg) {
        fail(`${theme}: missing token --${fg ? pair.bg : pair.fg} for ${pair.label}`)
        continue
      }
      const ratio = contrast(fg, bg, base)
      if (ratio < pair.min) {
        fail(`${theme}: ${pair.label} is ${ratio.toFixed(2)}:1, needs ${pair.min}:1 (${fg} on ${bg})`)
      }
    }

    // The filled accent button carries --accent-ink, not white.
    const button = contrast(set['accent-ink'], set.accent, base)
    if (button < 4.5) {
      fail(`${theme}: button label on the accent fill is ${button.toFixed(2)}:1, needs 4.5:1`)
    }

    // The primary button is --fg as a fill with --bg as its label.
    const primary = contrast(set.bg, set.fg, base)
    if (primary < 4.5) {
      fail(`${theme}: primary button label is ${primary.toFixed(2)}:1, needs 4.5:1`)
    }

    notes.push(
      `${theme}: accent button ${button.toFixed(2)}:1, primary button ${primary.toFixed(2)}:1, ` +
        `body ${contrast(set.fg, set.bg, base).toFixed(2)}:1, muted ${contrast(set['fg-muted'], set.bg, base).toFixed(2)}:1`
    )
  }
}
async function checkMarkup() {
  const html = read('index.html')

  if (!/^<!DOCTYPE html>/i.test(html.trim())) fail('index.html does not start with a doctype')
  if (!/<html lang="ru"/.test(html)) fail('index.html does not declare lang="ru"')
  if (!/<meta charset="utf-8">/i.test(html)) fail('index.html does not declare UTF-8')
  if (!/name="viewport"/.test(html)) fail('index.html has no viewport meta')

  // One h1, and headings that do not skip a level.
  const h1 = [...html.matchAll(/<h1[\s>]/g)].length
  if (h1 !== 1) fail(`index.html has ${h1} <h1> elements, expected exactly 1`)
  const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]))
  for (let i = 1; i < levels.length; i++) {
    if (levels[i] - levels[i - 1] > 1) fail(`heading level jumps from h${levels[i - 1]} to h${levels[i]}`)
  }

  // Every id referenced by aria-controls / href="#..." must exist.
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))
  for (const match of html.matchAll(/aria-controls="([^"]+)"/g)) {
    if (!ids.has(match[1])) fail(`aria-controls="${match[1]}" points at a missing id`)
  }
  for (const match of html.matchAll(/href="#([^"]+)"/g)) {
    if (!ids.has(match[1])) fail(`anchor href="#${match[1]}" points at a missing id`)
  }

  // The tabs must follow the pattern the script relies on.
  const tabs = [...html.matchAll(/role="tab"/g)].length
  const panels = [...html.matchAll(/role="tabpanel"/g)].length
  if (tabs !== panels) fail(`${tabs} tabs but ${panels} panels`)
  const selected = [...html.matchAll(/role="tab"[^>]*aria-selected="true"/g)].length
  if (tabs > 0 && selected !== 1) fail(`${selected} tabs are marked selected, expected 1`)
  const visiblePanels = [...html.matchAll(/role="tabpanel"(?![^>]*hidden)/g)].length
  if (tabs > 0 && visiblePanels !== 1) fail(`${visiblePanels} panels are visible on load, expected 1`)

  // Downloads must point at the release, not at a file that is not there.
  const releaseLinks = [...html.matchAll(/href="(https:\/\/github\.com\/[^"]*\/releases\/[^"]*)"/g)].length
  if (releaseLinks === 0) fail('no download links found')
  else notes.push(`${releaseLinks} download links point at GitHub Releases`)

  checkTagBalance(html, 'index.html')

  // Duplicate ids break aria-controls, anchors and getElementById at once.
  const allIds = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  const duplicates = allIds.filter((id, index) => allIds.indexOf(id) !== index)
  if (duplicates.length > 0) fail(`index.html repeats id(s): ${[...new Set(duplicates)].join(', ')}`)

  // The 404 page is what a visitor sees when a link rots, so it has to work
  // standalone: same charset, same stylesheet, a way back.
  const notFound = read('404.html')
  if (!/<meta charset="utf-8">/i.test(notFound)) fail('404.html does not declare UTF-8')
  if (!/href="styles\.css(\?v=[0-9a-f]{8})?"/.test(notFound)) {
    fail('404.html does not use the site stylesheet')
  }
  if (!/href="index.html"/.test(notFound)) fail('404.html has no link back to the site')
  if (!/name="robots" content="noindex"/.test(notFound)) fail('404.html should be noindex')
}

/** Tags that must balance. A browser silently repairs a stray </div>, which
 *  moves every following block — the layout looks broken with no error. */
const BALANCED_TAGS = [
  'div', 'section', 'article', 'ul', 'ol', 'li', 'p', 'h1', 'h2', 'h3',
  'details', 'summary', 'picture', 'figure', 'figcaption', 'main', 'header',
  'footer', 'nav', 'a', 'button', 'span', 'label'
]

function checkTagBalance(html, file) {
  for (const tag of BALANCED_TAGS) {
    const open = [...html.matchAll(new RegExp(`<${tag}(?=[\\s>])`, 'g'))].length
    const close = [...html.matchAll(new RegExp(`</${tag}>`, 'g'))].length
    if (open !== close) fail(`${file}: <${tag}> opened ${open} times but closed ${close}`)
  }
}

async function checkCss() {
  const css = read('styles.css')
  const open = (css.match(/{/g) || []).length
  const close = (css.match(/}/g) || []).length
  if (open !== close) fail(`styles.css has ${open} opening and ${close} closing braces`)

  // A stray "@media" without a breakpoint, or a typo'd property, is invisible
  // until the page looks wrong on someone's phone.
  if (/position:\s*fixed/.test(css) && /\.header/.test(css) && !/sticky/.test(css)) {
    notes.push('header uses fixed positioning')
  }

  // Every colour token used must be defined in both themes.
  const tokens = themeTokens(css)
  const used = new Set([...css.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]))
  for (const name of used) {
    if (name.startsWith('radius') || name.startsWith('shadow') || name === 'font' || name === 'wrap' || name === 'header-h') continue
    for (const theme of ['light', 'dark']) {
      if (!tokens[theme][name]) fail(`--${name} is used but not defined for the ${theme} theme`)
    }
  }
  notes.push(`${used.size} custom properties used, all defined in both themes`)
}

/**
 * The page must open and read with the network cable unplugged.
 *
 * Only *loading* positions are checked: `src`, `srcset`, stylesheet/preload/icon links,
 * `url()` and `@import` in the CSS, and `fetch` in the script. Two kinds of absolute URL
 * are deliberately allowed, because neither makes the browser request anything:
 *
 *  - the download buttons, which navigate to the release on a click;
 *  - `canonical`, `og:url` and `og:image`, which are metadata read by crawlers and link
 *    previews. Those have to be absolute, so a "no https anywhere" rule would forbid the
 *    very thing that makes a shared link show a picture.
 */
async function checkNoExternalRequests() {
  // Every document on the site, not just the landing page: a policy page that
  // pulled in a web font from somewhere would leak exactly as much.
  const PAGES = ['index.html', 'en/index.html', 'privacy.html', 'en/privacy.html']
  const html = PAGES.map((page) => read(page)).join('\n')
  const css = read('styles.css') + '\n' + read('fonts.css')
  const js = read('app.js') + '\n' + read('metrics.js')

  const loadingUrls = []
  for (const match of html.matchAll(/\s(?:src|srcset)="([^"]+)"/g)) {
    for (const part of match[1].split(',')) loadingUrls.push(part.trim().split(/\s+/)[0])
  }
  for (const match of html.matchAll(/<link[^>]+rel="(?:stylesheet|preload|icon|apple-touch-icon|manifest)"[^>]*>/g)) {
    const href = /href="([^"]+)"/.exec(match[0])
    if (href) loadingUrls.push(href[1])
  }
  for (const match of css.matchAll(/url\((["']?)([^"')]+)\1\)|@import\s+["']([^"']+)["']/g)) {
    loadingUrls.push(match[2] || match[3])
  }
  for (const match of js.matchAll(/(?:fetch|import)\s*\(\s*["']([^"']+)["']/g)) {
    loadingUrls.push(match[1])
  }

  const external = loadingUrls.filter((url) => /^(https?:)?\/\//.test(url) && !url.startsWith('data:'))
  if (external.length > 0) fail(`the page loads from the network: ${[...new Set(external)].slice(0, 3).join(', ')}`)

  // One third-party host is allowed to be *named*, and only in metrics.js: the
  // Metrika tag, which that file inserts after the visitor presses "Accept". It is
  // never written into the markup, which is why the check above can stay absolute.
  const METRIKA_TAG = 'https://mc.yandex.ru/metrika/tag.js'
  const metrics = read('metrics.js')
  if (metrics.split(METRIKA_TAG).length - 1 !== 1) {
    fail(`metrics.js should name ${METRIKA_TAG} exactly once`)
  }
  const hosts = new Set([...js.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((match) => match[1]))
  const strangeHosts = [...hosts].filter((host) => host !== 'mc.yandex.ru')
  if (strangeHosts.length > 0) fail(`a script mentions an unexpected host: ${strangeHosts.join(', ')}`)
  for (const page of PAGES) {
    if (read(page).includes('mc.yandex.ru')) fail(`${page} names the Metrika host in its own markup`)
  }

  // The links that deliberately leave the page all lead to the project's own
  // repository: the download buttons, the release notes, the source. The list
  // stays closed on purpose — anything else would point a reader at a page this
  // project does not control, and nothing here would check it.
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const slug = (pkg.repository?.url ?? '')
    .replace(/^git\+/, '')
    .replace(/^https:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
  if (!slug) fail('package.json has no repository.url, so external links cannot be tied to the project')

  const buttons = [...html.matchAll(/<a\s[^>]*href="(https?:\/\/[^"]+)"/g)].map((m) => m[1])
  const own = new RegExp(`^https://github\\.com/${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/|$)`, 'i')
  // The policy cites Yandex's own terms, which is the one place a reader is sent
  // somewhere this project does not control — deliberately, because the point of
  // citing them is that the reader can check them.
  const LEGAL = /^https:\/\/yandex\.ru\/legal\//
  const unexpected = buttons.filter((url) => !own.test(url) && !LEGAL.test(url))
  if (unexpected.length > 0) fail(`unexpected external link: ${[...new Set(unexpected)].slice(0, 3).join(', ')}`)

  notes.push(
    `no external resources; ${new Set(buttons).size} outbound links, into ${slug} and Yandex's legal pages`
  )
}

/**
 * The page is set in Inter and JetBrains Mono, served from `fonts/`.
 *
 * Two things can go wrong silently here. A @font-face pointing at a file that
 * was never copied renders in the fallback stack and looks *almost* right, so
 * nobody notices. And a Latin-only subset renders Cyrillic — the entire page —
 * in a fallback, which is far more obvious but only on a machine that lacks the
 * system fonts. Both are checked by name.
 */
async function checkFonts() {
  const css = read('fonts.css')
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1])
  if (faces.length === 0) {
    fail('styles.css declares no @font-face, so the page falls back to system fonts')
    return
  }

  const families = new Set()
  for (const face of faces) {
    const family = /font-family:\s*'([^']+)'/.exec(face)
    const src = /src:\s*url\('([^']+)'\)/.exec(face)
    const range = /unicode-range:\s*([^;]+);/.exec(face)

    if (!family) fail('a @font-face has no family name')
    if (!src) {
      fail('a @font-face has no src')
      continue
    }

    // A linked file breaks the file:// case: Chromium blocks a font fetched
    // from file:// as a cross-origin request, so the page silently falls back
    // to a system face when it is opened by double-click.
    if (/^data:font\/woff2;base64,/.test(src[1])) {
      const base64 = src[1].slice(src[1].indexOf(',') + 1)
      if (base64.length < 1000) fail(`inlined font for ${family[1]} is only ${base64.length} bytes`)
    } else if (/^https?:/.test(src[1])) {
      fail(`font ${src[1].slice(0, 60)} is loaded from the network`)
    } else if (/^fonts\//.test(src[1])) {
      fail(
        `font ${src[1]} is linked, not inlined — Chromium blocks fonts over file://, ` +
          `so the page falls back to a system face when opened by double-click. Run node scripts/build-fonts.cjs`
      )
    } else {
      fail(`font src ${src[1].slice(0, 60)} is neither an inlined woff2 nor a known form`)
    }

    if (!range) fail(`@font-face for ${family[1]} has no unicode-range, so both subsets download`)

    families.add(family[1])
  }

  // Cyrillic must be covered by an actual face, not left to the fallback.
  for (const family of families) {
    const cyrillic = faces.some(
      (face) => face.includes(`'${family}'`) && /U\+0400-045F/i.test(face)
    )
    if (!cyrillic) fail(`${family} has no Cyrillic range, so Russian text falls back to a system font`)
  }

  for (const family of ['Inter', 'JetBrains Mono']) {
    if (!families.has(family)) fail(`${family} is not declared in styles.css`)
  }

  // The page must actually use what it loads.
  const styles = read('styles.css')
  if (!/var\(--font-sans\)/.test(styles)) fail('--font-sans is declared but never used')
  if (!/var\(--font-mono\)/.test(styles)) fail('--font-mono is declared but never used')

  let total = 0
  for (const face of faces) {
    const src = /url\('(data:font\/woff2;base64,([^']+))'\)/.exec(face)
    if (src) total += Math.round((src[2].length * 3) / 4)
  }
  if (total > 200 * 1024) fail(`the fonts total ${(total / 1024).toFixed(0)} KB, which is too much for two families`)

  // The page must be told to load the file that carries them. The reference
  // carries a content hash, so the test allows for it.
  const html = read('index.html')
  if (!/<link rel="stylesheet" href="fonts\.css(\?v=[0-9a-f]{8})?">/.test(html)) {
    fail('index.html does not link fonts.css, so the page renders in system fonts')
  }
  notes.push(
    `${faces.length} @font-face rules, ${families.size} families, ${(total / 1024).toFixed(0)} KB inlined, Cyrillic covered`
  )
}

/**
 * The site's pictures must show the current mark.
 *
 * The logo is a dark tile with #A3C8F0 bars. Any picture still carrying the old
 * blue-gradient mark has no such pixels at all, so counting them is a direct test of
 * "was this file rebuilt after the logo changed". It has to be checked rather than
 * assumed: `favicon.svg` follows the source file automatically, but the rasterised
 * icons, the link preview and the screenshots are produced by separate scripts, and
 * forgetting one leaves a page whose tab icon is new and whose preview card is not.
 */
async function checkBrandMark() {
  const INK = [0xa3, 0xc8, 0xf0]
  const TOLERANCE = 24

  async function inkShare(file) {
    const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    let hits = 0
    for (let i = 0; i < data.length; i += info.channels) {
      if (
        Math.abs(data[i] - INK[0]) <= TOLERANCE &&
        Math.abs(data[i + 1] - INK[1]) <= TOLERANCE &&
        Math.abs(data[i + 2] - INK[2]) <= TOLERANCE
      ) {
        hits += 1
      }
    }
    return hits / (info.width * info.height)
  }

  const icons = ['favicon-32.png', 'apple-touch-icon.png', 'icon-512.png']
  for (const file of icons) {
    const target = path.join(SITE, file)
    if (!existsSync(target)) continue
    const share = await inkShare(target)
    // A 32 px icon has few pixels to spare; the mark covers roughly 8 % of the tile.
    if (share < 0.005) fail(`${file} has no pixels of the mark's ink, so it is not the current logo`)
  }

  // The preview card draws the mark at 30 px inside a dark card, which is a smaller
  // share of a 1200×630 canvas but still well above a handful of pixels.
  const og = path.join(SITE, 'og-image.png')
  if (existsSync(og) && (await inkShare(og)) < 0.0001) {
    fail('og-image.png has no pixels of the mark\'s ink, so the link preview shows the old logo')
  }

  notes.push(`${icons.length} icons and the preview card carry the current mark`)
}

async function checkSocialPreview() {
  for (const [name, page] of [['og-image.png', 'index.html'], ['og-image-en.png', 'en/index.html']]) {
    const file = path.join(SITE, name)
    if (!existsSync(file)) {
      fail(`missing file: ${name}, which ${page} offers as its link preview`)
      continue
    }
    const meta = await sharp(file).metadata()
    if (meta.width !== 1200 || meta.height !== 630) {
      fail(`${name} is ${meta.width}×${meta.height}, social previews expect 1200×630`)
    }
    const stat = await fs.stat(file)
    if (stat.size > 5 * 1024 * 1024) fail(`${name} is ${(stat.size / 1024 / 1024).toFixed(1)} MB, some platforms cap at 5 MB`)
    if (!read(page).includes(name)) fail(`${page} does not point at ${name}`)
  }
}

/**
 * The download buttons point at GitHub Releases, not at files next to the page.
 *
 * That is what makes the site publishable at all: three archives of 110–160 MB cannot
 * live in a repository, and a page whose buttons 404 is worse than no page. The links
 * are checked against the two facts that can drift — the repository they name and the
 * version in the file names — and, when `share/` happens to hold the archives, against
 * the actual file names as well.
 */
async function checkReleaseLinks() {
  const html = read('index.html')
  const links = [...html.matchAll(/href="(https:\/\/github\.com\/[^"]*\/releases\/[^"]*)"/g)].map((m) => m[1])
  if (links.length === 0) {
    fail('no GitHub Releases download links on the page')
    return
  }

  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const slug = (pkg.repository?.url ?? '')
    .replace(/^git\+/, '')
    .replace(/^https:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
  if (!slug) fail('package.json has no repository.url, so the release links cannot be tied to it')

  const archives = await fs.readdir(path.join(ROOT, 'share')).catch(() => [])
  const known = new Set(archives.filter((name) => name.endsWith('.zip')))

  for (const link of links) {
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/(.+)$/.exec(link)
    if (!match) {
      fail(`download link is not a "releases/latest/download" URL: ${link}`)
      continue
    }
    const [, linkSlug, file] = match
    if (slug && linkSlug.toLowerCase() !== slug.toLowerCase()) {
      fail(`download link points at ${linkSlug}, but package.json names ${slug}`)
    }
    if (!file.includes(pkg.version)) {
      fail(`download link ${file} does not carry version ${pkg.version} from package.json`)
    }
    if (known.size > 0 && !known.has(file)) {
      fail(`download link names ${file}, which is not in share/ — the file would 404`)
    }
  }

  for (const name of known) {
    if (!html.includes(name)) fail(`share/${name} exists but no download button offers it`)
  }

  notes.push(
    known.size > 0
      ? `${links.length} download links point at ${slug} releases, names match share/`
      : `${links.length} download links point at ${slug} releases (share/ is empty here, file names not cross-checked)`
  )
}

/**

 * The size promised on a download button must be the same number in both languages.
 *
 * The cards are generated one language at a time, so nothing used to notice that the
 * installer was "105 МБ" in Russian and "110 MB" in English. A visitor comparing the
 * two pages would have been promised two different files.
 *
 * Sizes are matched per card position rather than per file name, because the file
 * name is the one thing the build rewrites for a new version; the order of the cards
 * is fixed by the markup and is what a reader compares. The closing call to action
 * repeats the installer's size, so it is compared with the first card as well.
 */
function checkDownloadSizes() {
  const numberIn = (value) => (value.match(/[\d.,]+/) ?? [''])[0].replace(',', '.')

  function cardSizes(file) {
    const html = read(file)
    return [...html.matchAll(/<p class="dl-card__meta">([\s\S]*?)<\/p>/g)].map((match) => {
      const spans = [...match[1].matchAll(/<span>([^<]*)<\/span>/g)].map((span) => span[1].trim())
      return spans[0] ?? ''
    })
  }

  function closingSize(file) {
    const meta = /<p class="cta__meta">([\s\S]*?)<\/p>/.exec(read(file))
    return meta ? numberIn(meta[1].replace(/<[^>]+>/g, ' ')) : ''
  }

  const ru = cardSizes('index.html')
  const en = cardSizes('en/index.html')

  if (ru.length === 0) {
    fail('no download cards with a size on index.html')
    return
  }
  if (ru.length !== en.length) {
    fail(`the Russian page has ${ru.length} download cards, the English one has ${en.length}`)
    return
  }

  for (let index = 0; index < ru.length; index++) {
    const russian = ru[index]
    const english = en[index]
    if (!russian || !english) {
      fail(`download card ${index + 1}: one language is missing its size ("${russian}", "${english}")`)
      continue
    }
    // "105 МБ" and "105 MB" promise the same file; only the digits have to agree.
    if (numberIn(russian) !== numberIn(english)) {
      fail(`download card ${index + 1}: Russian says "${russian}", English says "${english}"`)
    }
  }

  // The closing line and the installer card describe the same file.
  const ctaRu = closingSize('index.html')
  const ctaEn = closingSize('en/index.html')
  if (!ctaRu || !ctaEn) {
    fail('the closing call to action no longer states the size in both languages')
  } else if (ctaRu !== ctaEn) {
    fail(`the closing line says ${ctaRu} MB in Russian and ${ctaEn} MB in English`)
  } else if (ctaRu !== numberIn(ru[0])) {
    fail(`the closing line says ${ctaRu} MB but the installer card says ${numberIn(ru[0])} MB`)
  }

  notes.push(`${ru.length} download cards and the closing line agree on size, in both languages`)
}

/**
 * Yandex.Webmaster's ownership proof, kept honest.
 *
 * The service asks for a file at a fixed address whose *name* contains a hash and
 * whose *body* repeats it:
 *
 *     yandex_bd3d96e39d2caf28.html  ->  Verification: bd3d96e39d2caf28
 *
 * Either half going wrong is silent. A rename still looks like a plausible file and
 * the site still deploys; editing the body while leaving the name alone still serves
 * a 200. Both leave the property unverified, and the first symptom would be
 * Webmaster quietly dropping the site days later.
 *
 * So the two are compared against each other rather than against a constant: whatever
 * the hash is, the name and the body must agree. Nothing else in the site is named
 * this way, so a second such file means someone edited by hand and left the old one
 * behind.
 */
function checkWebmasterProof() {
  const files = readdirSync(SITE).filter((name) => /^yandex_[0-9a-f]{16}\.html$/.test(name))
  if (files.length === 0) {
    fail('the Yandex.Webmaster verification file is missing from site/, so the property would lose its proof')
    return
  }
  if (files.length > 1) {
    fail(`there are ${files.length} verification files (${files.join(', ')}), but only one can be the current proof`)
  }

  for (const name of files) {
    const hash = /^yandex_([0-9a-f]{16})\.html$/.exec(name)[1]
    const body = read(name)

    // The body Yandex serves is fixed: it is not translated and carries none of our
    // markup. Comparing the whole thing means a stray editor, a "helpful" reformat or
    // a copied-in page all fail here instead of in Webmaster.
    const expected =
      '<html>\n    <head>\n        <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">\n' +
      `    </head>\n    <body>Verification: ${hash}</body>\n</html>\n`
    if (body.replace(/\r\n/g, '\n') !== expected) {
      fail(`${name}: the body does not match the hash in its own name (expected "Verification: ${hash}")`)
    }

    // The address it is checked at is the site root. A copy under en/ would prove
    // nothing, and would suggest someone mistook it for ordinary content.
    if (existsSync(path.join(SITE, 'en', name))) {
      fail(`${name} is also present under en/, where Yandex does not look`)
    }

    // It must not be advertised: it is a proof, not a page.
    if (read('sitemap.xml').includes(name)) fail(`sitemap.xml lists ${name}, which is not a page`)
    if (read('robots.txt').includes(name)) fail(`robots.txt mentions ${name}, which would only draw attention to it`)

    notes.push(`${name}: present, and its body carries the same hash as its name`)
  }
}

/**
 * The visit counter, and the consent that gates it.
 *
 * Three states are possible and only one of them is the default. With an empty
 * counter number the pages make no third-party request and set no cookie, and the
 * absence of a banner in the markup is part of that promise: a banner written into
 * the HTML would show even when counting is off, asking permission for nothing.
 *
 * With a number configured, everything must still be behind an explicit click. The
 * checks below cannot prove that by reading the script, so `scripts/test-metrics.cjs`
 * drives the page in a real browser and watches the network instead.
 */
function checkMetrics() {
  const js = read('metrics.js')
  const config = /var METRIKA_ID = '([^']*)';/.exec(js)
  if (!config) {
    fail('metrics.js has no METRIKA_ID line to configure')
    return
  }
  const id = config[1]
  const counting = id !== ''
  // Yandex issues six- to nine-digit numbers; this site's counter is 114491353.
  // Anything that is not a plain number there is a typo, a pasted URL or a leftover
  // quote, and the tag would silently fail to initialise.
  if (counting && !/^[0-9]{6,9}$/.test(id)) {
    fail(`METRIKA_ID is "${id}", which is not a plain counter number from Yandex`)
  }

  for (const page of ['index.html', 'en/index.html', 'privacy.html', 'en/privacy.html']) {
    if (read(page).includes('data-consent="banner"')) {
      fail(`${page} carries the consent banner in its markup`)
    }
  }
  if (!js.includes('flushot-analytics')) fail('metrics.js has no consent storage key')
  if (!js.includes('if (!METRIKA_ID) return;')) {
    fail('metrics.js does not bail out when no counter is configured, so it would ask for nothing')
  }
  // Two separate exits before the banner: no number, and a stored refusal. A file
  // that lost either of them would start asking on every visit, or never load.
  const bails = js.split('var consent = readConsent();').length - 1
  if (bails !== 1) fail('metrics.js no longer reads the stored answer before deciding')

  for (const page of ['index.html', 'en/index.html']) {
    if (!/src="(?:\.\.\/)?metrics\.js/.test(read(page))) fail(`${page} does not load metrics.js`)
  }

  // The policy has to exist in both languages and answer the questions the banner
  // raises: what is collected, who sees it, and how to say no afterwards.
  for (const [file, needles] of [
    ['privacy.html', ['Метрика', 'cookie', 'IP-адрес', 'data-consent-reset', 'Журналы сервера']],
    ['en/privacy.html', ['Metrika', 'cookie', 'IP address', 'data-consent-reset', 'Server logs']]
  ]) {
    const html = read(file)
    for (const needle of needles) if (!html.includes(needle)) fail(`${file} does not mention ${needle}`)
  }

  const sitemap = read('sitemap.xml')
  for (const loc of ['https://flushot.ink/privacy.html', 'https://flushot.ink/en/privacy.html']) {
    if (!sitemap.includes(loc)) fail(`sitemap.xml does not list ${loc}`)
  }

  // The footer was removed, and with it the standing link to the policy. What remains is the link in
  // the cookie banner, which every visitor sees before deciding — so the policy is still reachable, but
  // through metrics.js rather than through the page markup. Checked there, because checking the markup
  // would now report a policy that is in fact reachable.
  const metrics = read('metrics.js')
  if (!/privacy:\s*'privacy\.html'/.test(metrics)) {
    fail('metrics.js no longer links to the privacy policy, so nothing on the landing page does')
  }
  if (!/privacy:\s*'en\/privacy\.html'/.test(metrics) || !metrics.includes('new URL(text.privacy, SITE_ROOT)')) {
    fail('metrics.js has no privacy link for the English page')
  }

  notes.push(
    counting
      ? `Metrika counter ${id}: the tag loads only after "Accept", never before`
      : 'no Metrika counter configured: no third-party request, no cookie, no banner'
  )
}

/**
 * Every version stamp the page shows must be the version in package.json.
 *
 * The badge in the site header read "2.3.0" for two releases while the hero line,
 * the section title, the footer, the structured data and all three download links
 * said 2.4.x. It survived because the bump scripts replace the *current* string and
 * that badge was already two versions behind, so no pattern ever matched it — and
 * because the number carries no Cyrillic, the English-page check had no reason to
 * look at it either.
 *
 * Only structural places are examined. Prose that legitimately names an older
 * version ("available since 2.3.0") must not fail the build, so the check looks at
 * elements that are meant to describe *this* release.
 */
/**
 * The count in the prose has to match the count on the page.
 *
 * The reported bug was a heading that said "Два шага, одно вставление" — a wrong noun for the
 * idiom, which no count check can see. But the same report turned up a class of error that CAN
 * be checked: prose that still said "обе клавиши" after the program had grown a third one, and a
 * demo panel that showed two rows while the sentence above it promised three.
 *
 * So two things are compared: the number word the prose uses, and the number of rows the demo
 * actually renders. They come from the same markup, which is the only thing this script can see —
 * the program source lives on the other branch.
 */
function checkStatedCounts() {
  const html = read('index.html')

  // How many shortcut rows the demo renders.
  const rows = [...html.matchAll(/class="hotkey-row"/g)].length
  if (rows === 0) fail('the hotkey demo has no rows, so the section cannot demonstrate anything')

  // What the prose claims, in the same section and in the feature card.
  const claims = []
  const section = html.slice(html.indexOf('id="hotkeys"'), html.indexOf('id="screens"'))
  const sectionText = section.replace(/<[^>]+>/g, ' ')
  if (/все три клавиши|три клавиши/i.test(sectionText)) claims.push({ where: 'the hotkey section', count: 3 })
  if (/обе клавиши/i.test(sectionText)) claims.push({ where: 'the hotkey section', count: 2 })

  for (const claim of claims) {
    if (claim.count !== rows) {
      fail(`${claim.where} claims ${claim.count} shortcuts, but the demo renders ${rows}`)
    }
  }

  // The feature card makes the same promise about the number of keys.
  const card = /Все три клавиши назначаются/.test(html) ? 3 : /Обе клавиши назначаются/.test(html) ? 2 : null
  if (card !== null && card !== rows) {
    fail(`the feature card claims ${card} configurable shortcuts, but the demo renders ${rows}`)
  }

  notes.push(`${rows} shortcut rows in the demo, and the prose agrees with that number`)
}

/**
 * Phrases that are wrong in this text regardless of counting.
 *
 * Short on purpose: a general spell checker cannot know that "вставление" is a word but the
 * wrong one for putting a picture into a document. Each entry is a phrase this project actually
 * shipped and had to correct, so the list grows only when a real mistake is found.
 */
const WRONG_PHRASES = [
  ['одно вставление', 'одна вставка'],
  ['два шага, одно вставление', 'два шага, одна вставка'],
  ['обычные две', 'две обычные']
]

function checkWrongPhrases() {
  for (const page of ['index.html', 'privacy.html', 'en/index.html', 'en/privacy.html']) {
    const html = read(page)
    for (const [wrong, right] of WRONG_PHRASES) {
      if (html.includes(wrong)) fail(`${page}: "${wrong}" should be "${right}"`)
    }
  }
  notes.push(`${WRONG_PHRASES.length} known-bad phrases are absent from all four pages`)
}

/**
 * The search pages: five landing points, each in two languages.
 *
 * These pages exist to be found, which makes a whole class of failure invisible from the outside:
 * two of them competing for the same query, one left out of the sitemap, a translation that was
 * never written, a page nothing links to. None of that breaks the site, so none of it shows up
 * without being asked for by name.
 */
function checkSearchPages() {
  const { PAGES } = require('./seo-pages.cjs')

  if (PAGES.length === 0) {
    fail('the search-page data is empty')
    return
  }

  // Every page must actually be on disk, in both languages.
  for (const page of PAGES) {
    for (const file of [`${page.slug}/index.html`, `en/${page.slug}/index.html`]) {
      if (!existsSync(path.join(SITE, file))) fail(`missing file: ${file} (run "node scripts/build-seo-pages.cjs")`)
    }
  }

  const titles = new Map()
  const descriptions = new Map()
  const bodies = new Map()

  for (const page of PAGES) {
    for (const [lang, file] of [
      ['ru', `${page.slug}/index.html`],
      ['en', `en/${page.slug}/index.html`]
    ]) {
      if (!existsSync(path.join(SITE, file))) continue
      const html = read(file)
      const where = `${file}`

      // One H1, and it is the page's own.
      const h1s = [...html.matchAll(/<h1[\s>]/g)].length
      if (h1s !== 1) fail(`${where} has ${h1s} <h1> elements, expected exactly 1`)

      // A title and a description, unique across every page in the same language. Two pages with
      // the same title are two pages asking the search engine to pick one of them.
      const title = /<title>([^<]*)<\/title>/.exec(html)
      const description = /<meta name="description" content="([^"]*)"/.exec(html)
      if (!title) fail(`${where} has no <title>`)
      if (!description) fail(`${where} has no meta description`)
      if (title) {
        const key = `${lang}:${title[1]}`
        if (titles.has(key)) fail(`${where} and ${titles.get(key)} share the title "${title[1]}"`)
        else titles.set(key, where)
        if (title[1].length > 65) fail(`${where}: the title is ${title[1].length} characters, search engines cut it around 65`)
      }
      if (description) {
        const key = `${lang}:${description[1]}`
        if (descriptions.has(key)) fail(`${where} and ${descriptions.get(key)} share a description`)
        else descriptions.set(key, where)
        if (description[1].length > 165) {
          fail(`${where}: the description is ${description[1].length} characters, the snippet is cut around 160`)
        }
      }

      // No duplicated body: the pages are supposed to say different things, and two pages that
      // say the same thing are one page with two addresses.
      const bodyText = html
        .replace(/<script[\s\S]*?<\/script>/g, " ")
        .replace(/<style[\s\S]*?<\/style>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
      const key = `${lang}:${bodyText.length}`
      if (bodies.has(key)) fail(`${where} has the same length of body text as ${bodies.get(key)}, which is suspicious`)
      else bodies.set(key, where)

      // The canonical points at this page, not at the other language.
      const canonical = /<link rel="canonical" href="([^"]+)">/.exec(html)
      const expected = lang === "en" ? `https://flushot.ink/en/${page.slug}/` : `https://flushot.ink/${page.slug}/`
      if (!canonical) fail(`${where} has no canonical link`)
      else if (canonical[1] !== expected) fail(`${where}: the canonical is ${canonical[1]}, expected ${expected}`)

      // The full hreflang set, pointing at both languages and at this page as the default.
      for (const tag of ["ru", "en", "x-default"]) {
        if (!html.includes(`hreflang="${tag}"`)) fail(`${where} has no hreflang="${tag}" alternate`)
      }

      // Open Graph, or the link looks like a bare address wherever it is shared.
      for (const property of ["og:title", "og:description", "og:url", "og:image"]) {
        if (!html.includes(`property="${property}"`)) fail(`${where} has no ${property}`)
      }

      // Structured data that parses, and the two blocks Yandex actually uses.
      const schema = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)
      if (!schema) fail(`${where} has no structured data`)
      else {
        let parsed = null
        try {
          parsed = JSON.parse(schema[1])
        } catch (error) {
          fail(`${where}: the structured data is not valid JSON (${error.message})`)
        }
        if (parsed) {
          const types = (parsed["@graph"] || []).map((node) => node["@type"])
          for (const needed of ["WebPage", "BreadcrumbList", "FAQPage", "SoftwareApplication"]) {
            if (!types.includes(needed)) fail(`${where}: the structured data has no ${needed} block`)
          }
        }
      }

      // A download button the visitor can see without scrolling to the bottom.
      if (!/<a class="btn btn--primary btn--lg" href="[^"]*#download">/.test(html)) {
        fail(`${where} has no prominent download button above the fold`)
      }

      // Pictures carry their real size, so the page does not jump as they load.
      for (const match of html.matchAll(/<img\s([^>]+)>/g)) {
        const attrs = match[1]
        if (!/width="\d+"/.test(attrs) || !/height="\d+"/.test(attrs)) fail(`${where}: an <img> has no width/height`)
        const alt = /alt="([^"]*)"/.exec(attrs)
        if (!alt) fail(`${where}: an <img> has no alt attribute`)
        else if (alt[1].trim().length < 12 && !/aria-hidden/.test(attrs)) {
          fail(`${where}: an <img> has no useful alt text`)
        }
      }
    }
  }

  // No Cyrillic on an English page. The one exception is the label of the link back to Russian.
  for (const page of PAGES) {
    const file = `en/${page.slug}/index.html`
    if (!existsSync(path.join(SITE, file))) continue
    const scannable = read(file).split('aria-label="Русская версия"').join("")
    if (/[\u0400-\u04FF]/.test(scannable)) fail(`${file} still has Russian text on it`)
  }

  // Each page links to every other one and back to the landing page: a page nothing links to is a
  // page a crawler treats as unimportant.
  const resolve = (fromFile, href) => {
    if (/^(https?:|mailto:|#)/.test(href)) return null
    const base = path.posix.dirname(fromFile)
    return path.posix.normalize(path.posix.join(base, href)).replace(/\/$/, "")
  }

  for (const page of PAGES) {
    for (const file of [`${page.slug}/index.html`, `en/${page.slug}/index.html`]) {
      if (!existsSync(path.join(SITE, file))) continue
      const html = read(file)
      const targets = new Set(
        [...html.matchAll(/href="([^"]+)"/g)].map((match) => resolve(file, match[1])).filter(Boolean)
      )
      for (const other of PAGES) {
        if (other.slug === page.slug) continue
        const expected = file.startsWith("en/") ? `en/${other.slug}` : other.slug
        if (!targets.has(expected)) fail(`${file} does not link to ${other.slug}/`)
      }
      // And back to the landing page of its own language.
      const home = file.startsWith("en/") ? "en" : "."
      if (!targets.has(home)) fail(`${file} does not link back to the landing page`)
    }
  }

  // The landing page no longer links to the guides: the block that introduced them and the footer that
  // repeated them were both removed on request. They are reachable through the sitemap and from each
  // other, which is what the checks above verify — so this is a note rather than a requirement, and it
  // records the consequence instead of hiding it.
  for (const file of ["index.html", "en/index.html"]) {
    const html = read(file)
    const targets = new Set(
      [...html.matchAll(/href="([^"]+)"/g)].map((match) => resolve(file, match[1])).filter(Boolean)
    )
    const linked = PAGES.filter((page) => targets.has(file.startsWith("en/") ? `en/${page.slug}` : page.slug))
    if (linked.length === 0) {
      notes.push(`${file} links to none of the guides; they are reachable from the sitemap only`)
    } else if (linked.length < PAGES.length) {
      fail(`${file} links to some guides but not all, which reads as an oversight`)
    }
  }

  // The sitemap lists every page and every language, and says so with hreflang.
  const sitemap = read("sitemap.xml")
  for (const page of PAGES) {
    for (const url of [`https://flushot.ink/${page.slug}/`, `https://flushot.ink/en/${page.slug}/`]) {
      if (!sitemap.includes(`<loc>${url}</loc>`)) fail(`sitemap.xml does not list ${url}`)
    }
  }

  // robots.txt has to point at the sitemap, or the sitemap is a file nobody asks for.
  const robots = read("robots.txt")
  if (!robots.includes("Sitemap: https://flushot.ink/sitemap.xml")) fail("robots.txt does not name the sitemap")
  if (!/^User-agent: \*$/m.test(robots) || !/^Allow: \/$/m.test(robots)) fail("robots.txt does not allow the whole site")
  for (const page of PAGES) {
    if (robots.includes(`Disallow: /${page.slug}`)) fail(`robots.txt blocks ${page.slug}/, which exists to be found`)
  }

  notes.push(`${PAGES.length * 2} search pages: unique metadata, canonical, hreflang, structured data, sitemap`)
}

function checkVersionStamps() {
  const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  const pages = [
    { file: 'index.html', language: 'ru' },
    { file: 'en/index.html', language: 'en' }
  ]

  for (const { file, language } of pages) {
    const html = read(file)
    const stamps = [
      ['the header badge', /<span class="brand__ver">([^<]*)<\/span>/],
      ['the hero line', /class="eyebrow"[^>]*>([^<]*)</],
      ['the download heading', /id="download-title">([^<]*)</],
      ['the footer', /<div class="footer__brand">[\s\S]*?<span>([^<]*)<\/span>/],
      ['the structured data', /"softwareVersion": "([^"]*)"/]
    ]

    for (const [where, pattern] of stamps) {
      const match = pattern.exec(html)
      if (!match) {
        fail(`${file}: ${where} is missing — the page no longer states its version there`)
        continue
      }
      const text = match[1]
      const shown = /\d+\.\d+\.\d+/.exec(text)
      if (!shown) {
        fail(`${file}: ${where} shows no version number ("${text.trim()}")`)
        continue
      }
      if (shown[0] !== version) {
        fail(`${file}: ${where} says ${shown[0]}, but package.json says ${version}`)
      }
    }

    // Every download link names a file version, and they must all be this release.
    const links = [...html.matchAll(/releases\/latest\/download\/Flushot-([\d.]+)-/g)].map((match) => match[1])
    if (links.length === 0) fail(`${file}: there are no versioned download links`)
    for (const linked of links) {
      if (linked !== version) {
        fail(`${file}: a download button offers ${linked}, but the release is ${version}`)
      }
    }
  }

  // The search pages carry the number in the header badge, the footer and the structured data.
  {
    const { PAGES } = require('./seo-pages.cjs')
    for (const page of PAGES) {
      for (const file of [`${page.slug}/index.html`, `en/${page.slug}/index.html`]) {
        if (!existsSync(path.join(SITE, file))) continue
        const html = read(file)
        const badge = /<span class="brand__ver">([^<]*)<\/span>/.exec(html)
        const footer = /<div class="footer__brand">[\s\S]*?<span>([^<]*)<\/span>/.exec(html)
        const structured = /"softwareVersion": "([^"]*)"/.exec(html)
        for (const [where, match] of [
          ['the header badge', badge],
          ['the footer', footer],
          ['the structured data', structured]
        ]) {
          if (!match) {
            fail(`${file}: ${where} is missing`)
            continue
          }
          const shown = /\d+\.\d+\.\d+/.exec(match[1])
          if (!shown) fail(`${file}: ${where} shows no version number`)
          else if (shown[0] !== version) fail(`${file}: ${where} says ${shown[0]}, but package.json says ${version}`)
        }
      }
    }
  }

  // The policy pages state the version in their footer too, and nothing else would
  // catch them going stale: no badge, no download links, no structured data.
  for (const file of ['privacy.html', 'en/privacy.html']) {
    const match = /<div class="footer__brand">[\s\S]*?<span>([^<]*)<\/span>/.exec(read(file))
    if (!match) {
      fail(`${file}: the footer version is missing`)
      continue
    }
    const shown = /\d+\.\d+\.\d+/.exec(match[1])
    if (!shown) fail(`${file}: the footer shows no version number`)
    else if (shown[0] !== version) fail(`${file}: the footer says ${shown[0]}, but package.json says ${version}`)
  }

  notes.push(`every version stamp on both pages is ${version}`)
}

/**
 * Every asset the page loads must carry the hash of the file it points at.
 *
 * The server caches these URLs for a year, which is only safe while the URL
 * changes whenever the file does. A stale stamp would pin one version of the
 * stylesheet in a visitor's cache for a year, so this is a hard failure with the
 * command to fix it rather than a note.
 */
async function checkAssetStamps() {
  const ASSET = /\.(css|js|mjs|png|webp|jpg|jpeg|avif|svg|ico|woff2|webmanifest)$/
  const UNSTAMPED = new Set(['robots.txt', 'sitemap.xml', 'index.html', '404.html'])

  const pages = ['index.html', 'en/index.html', 'privacy.html', 'en/privacy.html', '404.html']
  for (const { slug } of require('./seo-pages.cjs').PAGES) {
    pages.push(`${slug}/index.html`, `en/${slug}/index.html`)
  }

  for (const page of pages) {
    const html = read(page)
    const pattern = /(?:href|src|srcset|content)="([^"]+)"/g
    let match
    let checked = 0
    while ((match = pattern.exec(html)) !== null) {
      const url = match[1]
      if (/^(https?:|mailto:|tel:|data:|#|\/\/)/.test(url) && !url.startsWith('https://flushot.ink/')) {
        continue
      }
      const withoutOrigin = url.startsWith('https://flushot.ink/')
        ? url.slice('https://flushot.ink/'.length)
        : url
      const [pathPart, query] = withoutOrigin.split('?')
      if (!pathPart || UNSTAMPED.has(pathPart) || !ASSET.test(pathPart)) continue

      // Absolute URLs resolve from the root; `../styles.css` on the English page
      // resolves from that page's own directory, which is where the browser looks.
      const base = url.startsWith('https://flushot.ink/') ? '' : path.dirname(page) === '.' ? '' : path.dirname(page)
      const file = path.resolve(SITE, base, pathPart)
      if (!existsSync(file)) continue // checkReferences already reports this
      // Same rule as scripts/stamp-assets.cjs: text is hashed with line endings
      // normalised so a CRLF checkout agrees with an LF one, and everything else
      // is hashed as raw bytes.
      const content = readFileSync(file)
      const expected = /\.(css|js|mjs|svg|webmanifest|html|json|txt)$/.test(pathPart)
        ? createHash('sha256')
            .update(content.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
            .digest('hex')
            .slice(0, 8)
        : createHash('sha256').update(content).digest('hex').slice(0, 8)
      const actual = /(?:^|&)v=([0-9a-f]{8})(?:&|$)/.exec(query || '')
      checked += 1
      if (!actual) {
        fail(`${page}: ${pathPart} has no ?v= stamp, so a changed file would be cached for a year`)
      } else if (actual[1] !== expected) {
        fail(
          `${page}: ${pathPart} carries ?v=${actual[1]} but the file hashes to ${expected} — run "node scripts/stamp-assets.cjs"`
        )
      }
    }
    notes.push(`${page}: ${checked} asset references carry a current content hash`)
  }
}

async function reportSize() {
  let total = 0
  for (const dir of [path.join('assets'), path.join('assets', 'en')]) {
    const entries = await fs.readdir(path.join(SITE, dir)).catch(() => [])
    for (const file of entries) {
      total += (await fs.stat(path.join(SITE, dir, file))).size
    }
  }
  const html = await fs.stat(path.join(SITE, 'index.html'))
  const css = await fs.stat(path.join(SITE, 'styles.css'))
  const js = await fs.stat(path.join(SITE, 'app.js'))
  notes.push(
    `page weight without archives: ${((html.size + css.size + js.size + total) / 1024).toFixed(0)} KB`
  )
}

async function main() {
  await checkFiles()
  await checkReferences()
  await checkEnglishPage()
  await checkImageAttributes()
  await checkContrast()
  await checkMarkup()
  await checkCss()
  await checkNoExternalRequests()
  checkWebmasterProof()
  checkMetrics()
  await checkFonts()
  await checkSocialPreview()
  await checkBrandMark()
  await checkReleaseLinks()
  checkDownloadSizes()
  checkStatedCounts()
  checkWrongPhrases()
  checkSearchPages()
  checkVersionStamps()
  await checkAssetStamps()
  await reportSize()

  for (const note of notes) console.log(`  · ${note}`)

  if (problems.length > 0) {
    console.error(`\n${problems.length} PROBLEM(S):`)
    for (const problem of problems) console.error(`  ✗ ${problem}`)
    process.exitCode = 1
  } else {
    console.log('\nSite checks passed.')
  }
}

main().catch((error) => {
  console.error('FAILED', error)
  process.exit(1)
})

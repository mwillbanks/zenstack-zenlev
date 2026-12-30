import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { conventionCatalog } from '../../src/conventions/catalog'
import { RuleOptions } from '../src/components/conventions/options'
import { FilePreview } from '../src/components/file-preview'
import { createEditor, editPolicy, editorOutput } from '../src/components/conventions/state'
import { ruleDirectory, families } from '../src/lib/rule-directory'
import { legacyDocPaths } from '../src/lib/doc-paths'
import { canonicalUrl, normalizeBase, siteDescription, toolkitPages } from '../src/lib/site'
import { documentationPages } from './documents'

const root = join(import.meta.dirname, '../.output/public')
const docs = join(import.meta.dirname, '../content/docs')
const base = normalizeBase(process.env.VITE_BASE_PATH ?? '/zenstack-zenlev/')
const pages = documentationPages(docs)
const docRoutes = pages.map((page) => page.route)
const toolRoutes = toolkitPages.map((page) => page.route)
const legacyRoutes = Object.keys(legacyDocPaths).map((slug) => '/docs/' + slug)
const expected = [
  'index.html',
  'logo.svg',
  '.nojekyll',
  'api/search',
  'llms.txt',
  'robots.txt',
  'sitemap.xml',
  ...[...docRoutes, ...toolRoutes, ...legacyRoutes].map((route) =>
    join(route.slice(1), 'index.html'),
  ),
]
const missing = expected.filter((path) => !existsSync(join(root, path)))
if (missing.length) throw new Error('Missing static output: ' + missing.join(', '))
const html = readFileSync(join(root, 'index.html'), 'utf8')
const workflowIds = ['lint', 'testing', 'migrate', 'agents']
const workflowPositions = workflowIds.map((id) => html.indexOf('id="' + id + '"'))
if (
  workflowPositions.some(
    (position, index) => position < 0 || (index > 0 && position <= workflowPositions[index - 1]!),
  )
)
  throw new Error('Missing or misordered homepage workflows')
for (const label of [
  'Set the standard.',
  'Dynamic models',
  'ZenStack extensions',
  'Run only what’s ready.',
  'Backfill v2',
  'Backfill v1',
  'Build index',
  'Archived',
  'Backfill v1 was not run.',
  'zenlev-linting',
]) {
  if (!html.includes(label)) throw new Error('Missing homepage content: ' + label)
}
const rolloutEdges = html.match(/<path\b[^>]*\bclass="rollout-edge[^"]*"[^>]*>[\s\S]*?<\/path>/g)
if (
  !rolloutEdges?.length ||
  rolloutEdges.some((edge) => !/<title>[^<]*\S[^<]*<\/title>/.test(edge))
)
  throw new Error('Homepage rollout edges must have nonempty SVG titles without JavaScript')
const comparisonPanels = html.match(/<details\b[^>]*\bname="deployment-comparison"/g)
if (comparisonPanels?.length !== 3)
  throw new Error('Homepage comparisons must be accessible without JavaScript')
for (const route of ['tools/conventions', 'tools/namespaces']) {
  if (!html.includes('href="' + base + route + '"'))
    throw new Error('Missing homepage tool link: ' + route)
}
const sample = editorOutput(
  editPolicy(createEditor(), {
    manual: {
      'review-indexes': {
        title: 'Review indexes',
        status: 'required',
        rationale: 'Check coverage',
        review: 'Confirm query plans',
      },
    },
  }),
)
if (!sample) throw new Error('Invalid handbook preview fixture')
const preview = renderToStaticMarkup(
  createElement(FilePreview, { name: 'DATABASE.md', source: sample.markdown }),
)
for (const marker of [
  '<table>',
  'data-enforcement="lint"',
  'data-enforcement="manual"',
  'Confirm query plans',
  'type="checkbox"',
  'Copy DATABASE.md',
  'Download DATABASE.md',
  'Expand DATABASE.md',
]) {
  if (!preview.includes(marker)) throw new Error('Missing rendered handbook feature: ' + marker)
}
const builder = readFileSync(join(root, 'tools', 'conventions', 'index.html'), 'utf8')
for (const label of [
  'Rule categories',
  'Migration safety',
  'PostgreSQL',
  'Manual review',
  'Scoped overrides',
  'Preview standards',
  'data-step="Export"',
]) {
  if (!builder.includes(label)) throw new Error('Missing conventions builder control: ' + label)
}
for (const [slug, labels] of [
  ['graph', ['Original dependency', 'Effective dependency']],
  ['rollback-recovery', ['Cascade Backfill rows', 'Compensate Backfill rows']],
] as const) {
  const guide = readFileSync(join(root, 'docs', 'guides', slug, 'index.html'), 'utf8')
  for (const label of labels) {
    if (!guide.includes('>' + label + '<')) throw new Error('Missing guide diagram label: ' + label)
  }
}
for (const { slug, tool, evidence } of [
  {
    slug: 'conventions',
    tool: 'conventions',
    evidence: ['Can I adopt conventions without replacing migrations?', 'conventions check'],
  },
  {
    slug: 'comparison',
    tool: 'namespaces',
    evidence: [
      'When is a linear workflow enough?',
      'One reviewed change is not one application deployment',
    ],
  },
  {
    slug: 'deployments',
    tool: 'namespaces',
    evidence: [
      'Switch every reader and writer to contact_email only, including the new dual writers.',
      'Test both histories when replacing the backfill',
      'Production skips archived v1',
    ],
  },
]) {
  const content = readFileSync(join(root, 'docs/guides', slug, 'index.html'), 'utf8')
  const body = content.split('<main', 2)[1]?.split('</main>', 1)[0] ?? ''
  if (!body.includes('href="' + base + 'tools/' + tool + '"'))
    throw new Error('Missing guide tool link: ' + slug)
  let bodyText = ''
  new HTMLRewriter()
    .on('main', {
      text(chunk) {
        bodyText += chunk.text
      },
    })
    .transform(content)
  for (const label of evidence) {
    if (!bodyText.includes(label))
      throw new Error('Missing crawlable guide content: ' + slug + ': ' + label)
  }
}
const search = JSON.parse(readFileSync(join(root, 'api/search'), 'utf8'))
if (search?.type !== 'advanced' || !Array.isArray(search.internalDocumentIDStore?.internalIdToId))
  throw new Error('Search index is invalid')
const indexedIds = new Set(search.internalDocumentIDStore.internalIdToId)
for (const route of docRoutes) {
  if (!indexedIds.has(route)) throw new Error('Page missing from search: ' + route)
}
for (const [alias, canonical] of Object.entries(legacyDocPaths)) {
  if (indexedIds.has('/docs/' + alias)) throw new Error('Legacy URL appears in search: ' + alias)
  const content = readFileSync(join(root, 'docs', alias, 'index.html'), 'utf8')
  const href = canonicalUrl('/docs/' + canonical, base)
  if (!content.includes('rel="canonical" href="' + href + '"'))
    throw new Error('Missing canonical link for ' + alias)
}
if (JSON.stringify(search).includes('_skills')) throw new Error('Skill sources appear in search')

function verifyMetadata(route: string, title: string, description: string, canonicalRoute = route) {
  const content = readFileSync(join(root, route.slice(1), 'index.html'), 'utf8')
  const head = content.slice(0, content.indexOf('</head>'))
  const escapedTitle = Bun.escapeHTML(title)
  const escapedDescription = Bun.escapeHTML(description)
  const url = canonicalUrl(canonicalRoute, base)
  if (
    Array.from(head.matchAll(/<title>/g)).length !== 1 ||
    !head.includes('<title>' + escapedTitle + '</title>')
  )
    throw new Error('Invalid page title on ' + route)
  for (const tag of [
    'name="description" content="' + escapedDescription + '"',
    'property="og:title" content="' + escapedTitle + '"',
    'property="og:description" content="' + escapedDescription + '"',
    'property="og:url" content="' + url + '"',
    'name="twitter:card" content="summary_large_image"',
    'property="og:image" content="' + canonicalUrl('/', base) + 'zenlev-social.png"',
    'name="twitter:image" content="' + canonicalUrl('/', base) + 'zenlev-social.png"',
    'name="twitter:title" content="' + escapedTitle + '"',
    'name="twitter:description" content="' + escapedDescription + '"',
    'rel="canonical" href="' + url + '"',
  ]) {
    if (!content.includes(tag)) throw new Error('Missing metadata on ' + route + ': ' + tag)
  }
  if (Array.from(content.matchAll(/rel="canonical"/g)).length !== 1)
    throw new Error('Duplicate canonical on ' + route)
}
verifyMetadata('/', 'Zenlev — Database engineering for ZenStack V3', siteDescription)
const metadata = { titles: new Set<string>(), descriptions: new Set([siteDescription]) }
for (const page of pages) {
  if (metadata.titles.has(page.title)) throw new Error('Duplicate title on ' + page.route)
  if (metadata.descriptions.has(page.description))
    throw new Error('Duplicate documentation description on ' + page.route)
  metadata.titles.add(page.title)
  metadata.descriptions.add(page.description)
  verifyMetadata(page.route, page.title + ' | Zenlev', page.description)
}
for (const [alias, destination] of Object.entries(legacyDocPaths)) {
  const page = pages.find((candidate) => candidate.route === '/docs/' + destination)
  if (!page) throw new Error('Missing alias destination: ' + destination)
  verifyMetadata('/docs/' + alias, page.title + ' | Zenlev', page.description, page.route)
}
for (const page of toolkitPages) {
  verifyMetadata(page.route, page.title, page.description)
  const content = readFileSync(join(root, page.route.slice(1), 'index.html'), 'utf8')
  if (!content.includes('application/ld+json') || !content.includes('WebApplication'))
    throw new Error('Missing application structured data: ' + page.route)
  if (/name="robots" content="[^"\n]*noindex/.test(content))
    throw new Error('Tool is not indexable: ' + page.route)
}
const canonicalRoutes = new Set(
  ['/', ...docRoutes, ...toolRoutes].map((route) => canonicalUrl(route, base)),
)
const sitemap = readFileSync(join(root, 'sitemap.xml'), 'utf8')
const locations = Array.from(sitemap.matchAll(/<loc>([^<]+)<\/loc>/g), (match) => match[1]!)
if (
  locations.length !== canonicalRoutes.size ||
  new Set(locations).size !== locations.length ||
  locations.some((location) => !canonicalRoutes.has(location))
)
  throw new Error('Sitemap does not match the published canonical route inventory')
const robots = readFileSync(join(root, 'robots.txt'), 'utf8')
if (
  robots !==
  'User-agent: *\nAllow: ' + base + '\n\nSitemap: ' + canonicalUrl('/', base) + 'sitemap.xml\n'
)
  throw new Error('Invalid robots.txt or sitemap location')
const llms = readFileSync(join(root, 'llms.txt'), 'utf8')
if (
  !llms.startsWith('# Zenlev\n') ||
  ![...toolRoutes, '/docs/guides/agent-skills', '/docs/guides/comparison'].every((route) =>
    llms.includes(canonicalUrl(route, base)),
  )
)
  throw new Error('Missing llms.txt title or agent skills guide')
const llmsLinks = Array.from(llms.matchAll(/\]\((https:[^)]+)\)/g), (match) => match[1]!)
if (!llmsLinks.length || llmsLinks.some((url) => !canonicalRoutes.has(url)))
  throw new Error('llms.txt contains a noncanonical or unpublished link')
if (
  sitemap.includes('_skills') ||
  llms.includes('_skills') ||
  existsSync(join(root, 'docs/guides/_skills'))
)
  throw new Error('Skill sources were published as documentation')
const overview = readFileSync(join(root, 'docs/index.html'), 'utf8')
const sidebar = /<aside id="nd-sidebar"[^>]*>([\s\S]*?)<\/aside>/.exec(overview)?.[1] ?? ''
const social = readFileSync(join(root, 'zenlev-social.png'))
if (social.readUInt32BE(16) !== 1200 || social.readUInt32BE(20) !== 630)
  throw new Error('Incorrect social image dimensions')
for (const group of ['Tools', 'Guides', 'Reference', 'Quick Start']) {
  if (!sidebar.includes('>' + group + '<')) throw new Error('Missing navigation group: ' + group)
}
for (const anchor of ['a-deliberate-migration-workflow', 'database-connections']) {
  if (!overview.includes(' id="' + anchor + '"'))
    throw new Error('Missing overview anchor: ' + anchor)
}
for (const slug of ['linting', 'testing', 'migrations', 'agent-skills', 'dynamic-tables']) {
  const route = '/docs/quick-start/' + slug
  const walkthrough = readFileSync(join(root, route, 'index.html'), 'utf8')
  const navigation = walkthrough.match(/<aside id="nd-sidebar"[^>]*>([\s\S]*?)<\/aside>/)?.[1] ?? ''
  if (
    !navigation.includes('>Getting started<') ||
    !navigation.includes('href="' + base + route.slice(1) + '"') ||
    !llms.includes(canonicalUrl(route, base))
  )
    throw new Error('Missing Quick Start navigation: ' + route)
}
const lintGuide = readFileSync(join(root, 'docs/guides/linting/index.html'), 'utf8')
let guidance = ''
new HTMLRewriter()
  .on('main', {
    text(chunk) {
      guidance += chunk.text
    },
  })
  .transform(lintGuide)
for (const phrase of [
  'migration-safety',
  'dropTable',
  'statement-budget',
  'backfill in batches',
  'unknown transaction scope',
  'Aligned generated operations need no SQL parser',
  'Missing SQL parsers produce coverage warnings',
]) {
  if (!guidance.includes(phrase)) throw new Error('Missing lint guidance: ' + phrase)
}
if (guidance.includes('usually the SQL parser for its dialect'))
  throw new Error('Obsolete migration parser guidance')
const lintIndex = readFileSync(join(root, 'docs/reference/lint-rules/index.html'), 'utf8')
const listing =
  lintIndex.match(
    /<section[^>]*aria-label="Built-in lint rules"[^>]*>([\s\S]*?)<\/section>/,
  )?.[1] ?? ''
if (
  !listing.includes('<table') ||
  ruleDirectory.length !== Object.keys(conventionCatalog.rules).length ||
  new Set(ruleDirectory.map((rule) => rule.slug)).size !== ruleDirectory.length ||
  new Set(ruleDirectory.map((rule) => rule.slug)).size !==
    pages.filter((page) => page.route.startsWith('/docs/reference/rules/')).length
)
  throw new Error('Lint directory must cover all rule pages')
for (const rule of ruleDirectory) {
  const path = 'docs/reference/rules/' + rule.slug
  const markup = readFileSync(join(root, path, 'index.html'), 'utf8')
  const nav = markup.split('</aside>')[0]!
  const row = listing.split('<tr>').find((item) => item.includes('>' + rule.id + '</a>'))
  const description = renderToStaticMarkup(createElement('td', null, rule.description))
  if (!row?.includes(description) || !row.includes('data-level="' + rule.level + '"'))
    throw new Error('Incorrect lint metadata: ' + rule.id)
  const schema = conventionCatalog.rules[rule.id]?.schema[0] as {
    properties?: { variants?: { properties?: Record<string, unknown> } }
  }
  const variants = Object.keys(schema?.properties?.variants?.properties ?? {})
  if (variants.length) {
    const controls = renderToStaticMarkup(
      createElement(RuleOptions, { id: rule.id, inherited: rule.level, change: () => {} }),
    )
    for (const variant of variants) {
      const documented =
        markup.includes('>' + variant + '<') || markup.includes('>variants.' + variant + '<')
      if (!controls.includes('>' + variant + '<select') || !documented)
        throw new Error('Missing variant control or documentation: ' + rule.id + ':' + variant)
    }
  }
  if (
    listing.split('href="' + base + path + '"').length !== 2 ||
    !listing.includes('>' + rule.id + '</a>') ||
    !nav.includes('>' + rule.category + '<') ||
    !nav.includes('>All rules<')
  )
    throw new Error('Missing lint rule link: ' + rule.id)
}
for (const category of Object.values(families))
  if (!listing.includes('>' + category + '<')) throw new Error('Missing filter: ' + category)
const testingGuide = readFileSync(join(root, 'docs/guides/testing/index.html'), 'utf8')
for (const anchor of [
  'create-an-isolated-database-suite',
  'select-one-bootstrap-source',
  'apply-the-zmodel',
  'replay-migrations',
  'test-access-policies-and-postgresql-rls',
  'test-mysql-behavior',
  'use-typed-mocks-for-application-decisions',
  'choose-an-isolation-strategy',
]) {
  if (!testingGuide.includes(' id="' + anchor + '"'))
    throw new Error('Missing testing guide anchor: ' + anchor)
}
for (const page of pages.filter((page) => page.route.startsWith('/docs/testing/'))) {
  const content = readFileSync(join(root, page.route, 'index.html'), 'utf8')
  if (
    !content.split('</aside>')[0]!.includes('href="' + base + page.route.slice(1) + '"') ||
    !llms.includes(canonicalUrl(page.route, base))
  )
    throw new Error('Missing testing guide: ' + page.route)
}
const migrationGuide = readFileSync(join(root, 'docs/guides/migrations/index.html'), 'utf8')
if (Array.from(migrationGuide.matchAll(/<figcaption\b/g)).length < 2)
  throw new Error('The migration guide diagrams were not prerendered')
for (const name of ['migration.ts', 'workflow.yml']) {
  const markup = renderToStaticMarkup(createElement(FilePreview, { name, source: 'example' }))
  if (markup.includes('file-modes') || !markup.includes('data-code="true"'))
    throw new Error('Unexpected preview switcher for ' + name)
}
for (const page of expected.filter((path) => path.endsWith('.html'))) {
  const content = readFileSync(join(root, page), 'utf8')
  if (!content.includes(base + 'logo.svg')) throw new Error('Missing favicon on ' + page)
  for (const match of content.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const target = match[1]!
    if (target.startsWith('./'))
      throw new Error('Relative link depends on trailing slash: ' + page + ' ' + target)
    if (!target.startsWith('/') || target.startsWith('//')) continue
    const url = new URL(target, 'https://zenlev.invalid')
    if (!url.pathname.startsWith(base))
      throw new Error('Link escapes repository base on ' + page + ': ' + target)
    const path = join(root, decodeURIComponent(url.pathname.slice(base.length)))
    if (!existsSync(path) && !existsSync(join(path, 'index.html')))
      throw new Error('Missing local link or asset on ' + page + ': ' + target)
    if (url.hash && url.pathname.startsWith(base + 'docs/')) {
      const linkedPage = readFileSync(join(path, 'index.html'), 'utf8')
      const fragment = Bun.escapeHTML(decodeURIComponent(url.hash.slice(1)))
      if (!linkedPage.includes(' id="' + fragment + '"'))
        throw new Error('Missing documentation anchor on ' + page + ': ' + target)
    }
  }
}

const css = readFileSync(join(import.meta.dirname, '../src/styles/app.css'), 'utf8')
const defaults = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.resolve('fumadocs-ui/css/neutral.css'))),
    'lib/default-colors.css',
  ),
  'utf8',
)
function declarations(source: string, selector: string) {
  const body = source.split(selector + ' {')[1]?.split('}')[0]
  if (!body) throw new Error('Missing color selector: ' + selector)
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]),
  )
}
function luminance(color: string): number {
  let channels: number[]
  if (color.startsWith('#')) {
    const hex = color.slice(1)
    const expanded = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex
    channels = [0, 2, 4].map(
      (offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16) / 255,
    )
  } else {
    const match = /^hsl\(0, 0%, ([\d.]+)%\)$/.exec(color)
    if (!match) throw new Error('Unsupported contrast color: ' + color)
    channels = Array(3).fill(Number(match[1]) / 100)
  }
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  )
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722
}
for (const [selector, inherited] of [
  [':root', '@theme'],
  ['.dark', '.dark'],
]) {
  const colors = { ...declarations(defaults, inherited!), ...declarations(css, selector!) }
  for (const [foreground, background] of [
    ['--zenlev-accent', '--color-fd-background'],
    ['--color-fd-primary-foreground', '--color-fd-primary'],
  ]) {
    const a = luminance(colors[foreground!]!)
    const b = luminance(colors[background!]!)
    const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    if (contrast < 4.5)
      throw new Error(selector + ' ' + foreground + ' contrast below 4.5: ' + contrast)
  }
}
console.log('Static pages, repository links, assets, search, and brand contrast verified')

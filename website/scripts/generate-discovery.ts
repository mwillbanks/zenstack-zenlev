import { Resvg } from '@resvg/resvg-js'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  canonicalUrl,
  normalizeBase,
  quickStarts,
  siteDescription,
  toolkitPages,
} from '../src/lib/site'
import { documentationPages } from './documents'

const root = join(import.meta.dirname, '..')
const output = join(root, '.output/public')
const base = normalizeBase(process.env.VITE_BASE_PATH ?? '/zenstack-zenlev/')
const pages = documentationPages(join(root, 'content/docs'))
const discoverablePages = [...pages, ...toolkitPages]
const routes = ['/', ...discoverablePages.map((page) => page.route)]
const escapeXml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const sitemap = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...routes.map((route) => '  <url><loc>' + escapeXml(canonicalUrl(route, base)) + '</loc></url>'),
  '</urlset>',
  '',
].join('\n')
writeFileSync(join(output, 'sitemap.xml'), sitemap)
writeFileSync(
  join(output, 'robots.txt'),
  'User-agent: *\nAllow: ' + base + '\n\nSitemap: ' + canonicalUrl('/', base) + 'sitemap.xml\n',
)

const logo = readFileSync(join(output, 'logo.svg'), 'utf8').replace(
  '<svg ',
  '<svg x="787" y="120" width="380" height="380" ',
)
const social = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
<defs><radialGradient id="glow"><stop stop-color="#493361"/><stop offset="1" stop-color="#121212"/></radialGradient></defs>
<rect width="1200" height="630" fill="#121212"/>
<circle cx="940" cy="320" r="450" fill="url(#glow)"/>
${logo}
<g font-family="DejaVu Sans, Arial, sans-serif" fill="#fafafa">
<text x="70" y="155" font-weight="700" font-size="88">Zenlev</text>
<text x="74" y="264" font-size="54" font-weight="700">Database engineering</text>
<text x="74" y="337" font-size="54" font-weight="700" fill="#ff996b">for ZenStack V3</text>
<text x="76" y="421" font-size="30">Linting · Testing · Migrations · Agent Skills</text>
<text x="76" y="537" font-size="26" fill="#bca6ff">Lint and migrate with standalone Kysely</text>
</g></svg>`)
if (!social.toString().includes('<path')) throw new Error('Invalid social image')
writeFileSync(join(output, 'zenlev-social.png'), social.render().asPng())

const sections = {
  'Start here': [
    '/docs',
    '/docs/guides/quick-start',
    ...quickStarts.map(({ slug }) => '/docs/quick-start/' + slug),
  ],
  'Linting and conventions': [
    '/docs/guides/linting',
    '/docs/guides/conventions',
    '/tools/conventions',
  ],
  Testing: [
    '/docs/guides/testing',
    ...pages.filter((page) => page.route.startsWith('/docs/testing/')).map((page) => page.route),
  ],
  'Lint rule reference': [
    '/docs/reference/lint-rules',
    ...pages
      .filter((page) => page.route.startsWith('/docs/reference/rules/'))
      .map((page) => page.route),
  ],
  'Plan and run migrations': [
    '/docs/guides/migrations',
    '/docs/guides/graph',
    '/docs/guides/namespaces',
    '/docs/guides/deployments',
    '/docs/guides/schema-changes',
    '/docs/guides/comparison',
    '/tools/namespaces',
  ],
  'ZenStack extensions': [
    '/docs/dynamic-models',
    '/docs/dynamic-models/quickstart',
    '/docs/dynamic-models/operations',
    '/docs/dynamic-models/permissions',
  ],
  'Agent guidance': ['/docs/guides/agent-skills'],
  'Rollback and recovery': [
    '/docs/guides/rollback-recovery',
    '/docs/guides/baseline',
    '/docs/guides/adoption',
  ],
  Reference: [
    '/docs/reference/configuration',
    '/docs/reference/commands',
    '/docs/reference/api',
    '/docs/dialects',
  ],
}
const llms = ['# Zenlev', '', '> ' + siteDescription, '']
for (const [heading, selected] of Object.entries(sections)) {
  llms.push('## ' + heading, '')
  for (const route of selected) {
    const page = discoverablePages.find((candidate) => candidate.route === route)
    if (!page) throw new Error('Missing llms.txt page ' + route)
    llms.push('- [' + page.title + '](' + canonicalUrl(route, base) + ') — ' + page.description)
  }
  llms.push('')
}
writeFileSync(join(output, 'llms.txt'), llms.join('\n'))

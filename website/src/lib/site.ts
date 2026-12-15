export const siteOrigin = 'https://mwillbanks.github.io'
export const siteDescription =
  'Database engineering toolkit for ZenStack V3: linting, testing, TypeScript migrations, Agent Skills and dynamic models. Lint and migrate with standalone Kysely.'

export const quickStarts = [
  { name: 'Linting', slug: 'linting' },
  { name: 'Testing', slug: 'testing' },
  { name: 'Migrations', slug: 'migrations' },
  { name: 'Agent Skills', slug: 'agent-skills' },
  { name: 'Dynamic tables', slug: 'dynamic-tables' },
] as const

export const toolkitPages = [
  {
    route: '/tools/conventions',
    title: 'Database conventions builder | Zenlev',
    description:
      'Edit database lint rules and export a portable conventions manifest, handbook, and lint configuration.',
  },
  {
    route: '/tools/namespaces',
    title: 'Namespace planner | Zenlev',
    description:
      'Plan dependency-aware migration windows and export a portable rollout project, migrations, and operator instructions.',
  },
] as const

export function normalizeBase(base: string): string {
  return '/' + base.split('/').filter(Boolean).join('/') + (base === '/' ? '' : '/')
}

export function canonicalUrl(path: string, base: string): string {
  const suffix = path.split('/').filter(Boolean).join('/')
  return siteOrigin + normalizeBase(base) + (suffix ? suffix + '/' : '')
}

export function pageHead(title: string, description: string, path: string, base: string) {
  const url = canonicalUrl(path, base)
  const image = canonicalUrl('/', base) + 'zenlev-social.png'
  const imageAlt = 'Zenlev — Database engineering for ZenStack V3 and standalone Kysely'
  const type = toolkitPages.some((page) => page.route === path)
    ? 'WebApplication'
    : path === '/'
      ? 'WebSite'
      : 'TechArticle'
  return {
    scripts: [
      {
        type: 'application/ld+json',
        children: JSON.stringify({
          '@context': 'https://schema.org',
          '@type': type,
          name: title.split(' | ')[0],
          ...(type === 'TechArticle' ? { headline: title.split(' | ')[0] } : {}),
          description,
          image,
          url,
        }).replaceAll('<', '\\u003c'),
      },
    ],
    links: [{ rel: 'canonical', href: url }],
    meta: [
      { title },
      { name: 'description', content: description },
      { property: 'og:type', content: type === 'TechArticle' ? 'article' : 'website' },
      { property: 'og:site_name', content: 'Zenlev' },
      { property: 'og:title', content: title },
      { property: 'og:description', content: description },
      { property: 'og:url', content: url },
      { property: 'og:image', content: image },
      { property: 'og:image:alt', content: imageAlt },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:image', content: image },
      { name: 'twitter:image:alt', content: imageAlt },
      { name: 'twitter:title', content: title },
      { name: 'twitter:description', content: description },
    ],
  }
}

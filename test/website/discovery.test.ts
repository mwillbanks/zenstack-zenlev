import { expect, test } from 'bun:test'
import { canonicalUrl, pageHead, toolkitPages } from '../../website/src/lib/site'

test('publishes both tools with canonical base-aware application metadata', () => {
  expect(toolkitPages.map(({ route }) => route)).toEqual([
    '/tools/conventions',
    '/tools/namespaces',
  ])
  for (const { route, title, description } of toolkitPages) {
    const head = pageHead(title, description, route, '/zenstack-zenlev/')
    const canonical = canonicalUrl(route, '/zenstack-zenlev/')
    expect(head.links).toContainEqual({ rel: 'canonical', href: canonical })
    expect(head.scripts).toContainEqual({
      type: 'application/ld+json',
      children: JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'WebApplication',
        name: title.split(' | ')[0],
        description,
        image: 'https://mwillbanks.github.io/zenstack-zenlev/zenlev-social.png',
        url: canonical,
      }),
    })
  }
})

test('escapes homepage structured data and identifies technical documentation', () => {
  const description = '</script><script>unexpected</script>'
  const home = pageHead('Zenlev | Home', description, '/', '/')
  const [script] = home.scripts
  expect(script?.children).not.toContain('<')
  expect(JSON.parse(script!.children)).toMatchObject({
    '@type': 'WebSite',
    name: 'Zenlev',
    description,
    url: 'https://mwillbanks.github.io/',
  })
  const docs = pageHead('Reference', 'Commands', '/docs/reference', '/zenstack-zenlev/')
  expect(JSON.parse(docs.scripts[0]!.children)).toMatchObject({
    '@type': 'TechArticle',
    headline: 'Reference',
    image: 'https://mwillbanks.github.io/zenstack-zenlev/zenlev-social.png',
  })
  expect(docs.meta).toContainEqual({ name: 'twitter:card', content: 'summary_large_image' })
  expect(docs.links).toEqual([
    { rel: 'canonical', href: 'https://mwillbanks.github.io/zenstack-zenlev/docs/reference/' },
  ])
})

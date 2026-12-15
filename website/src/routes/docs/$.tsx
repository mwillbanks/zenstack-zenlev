import { createFileRoute, notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { staticFunctionMiddleware } from '@tanstack/start-static-server-functions'
import { basePathStaticFunctionMiddleware } from '@/lib/static-function-middleware'
import { useFumadocsLoader } from 'fumadocs-core/source/client'
import { docs } from '@/lib/docs'
import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page'
import { Suspense, use } from 'react'
import { getMDXComponents } from '@/components/mdx'
import { baseOptions } from '@/lib/layout.shared'
import { families, ruleDirectory } from '@/lib/rule-directory'
import { source } from '@/lib/source'
import { legacyDocPaths } from '@/lib/doc-paths'
import { pageHead, quickStarts, siteDescription, toolkitPages } from '@/lib/site'

export const Route = createFileRoute('/docs/$')({
  component: Page,
  loader: async ({ params }) => {
    const slugs = params._splat?.split('/') ?? []
    const data = await loadPage({ data: slugs })
    await docs.getPage(data.path)?.preload()
    return data
  },
  head: ({ loaderData }) =>
    loaderData
      ? pageHead(
          loaderData.title + ' | Zenlev',
          loaderData.description,
          loaderData.route,
          import.meta.env.BASE_URL,
        )
      : {},
})

function documentationTree() {
  const tree = source.getPageTree()
  type Node = (typeof tree.children)[number]
  const pages = new Map<string, Extract<Node, { type: 'page' }>>()
  function collect(nodes: Node[]) {
    for (const node of nodes) {
      if (node.type === 'page') pages.set(node.url, node)
      if (node.type === 'folder')
        collect(node.index ? [node.index, ...node.children] : node.children)
    }
  }
  collect(tree.children)
  const page = (slug: string) => {
    const url = '/docs' + (slug ? '/' + slug : '')
    const item = pages.get(url)
    if (!item) throw new Error('Missing documentation page: ' + url)
    pages.delete(url)
    return item
  }
  const folder = (name: string, children: Node[]): Node => ({ type: 'folder', name, children })
  const guides = (...slugs: string[]) => slugs.map((slug) => page('guides/' + slug))
  const children: Node[] = [
    page(''),
    folder('Quick Start', [
      page('guides/quick-start'),
      ...quickStarts.map(({ slug, name }) => ({ ...page('quick-start/' + slug), name })),
    ]),
    folder(
      'Tools',
      toolkitPages.map((tool) => ({
        type: 'page',
        name: tool.title.split(' | ')[0],
        url: tool.route,
      })),
    ),
    folder('Guides', [
      { ...page('guides'), name: 'Guide directory' },
      folder('Linting', guides('linting', 'conventions')),
      folder('Testing', [
        page('guides/testing'),
        ...['mocks', 'database', 'bootstrap', 'pglite', 'isolation', 'postgresql', 'mysql'].map(
          (slug) => page('testing/' + slug),
        ),
      ]),
      folder('Agent Skills', guides('agent-skills')),
      folder('Migrations', [
        ...guides(
          'migrations',
          'deployments',
          'namespaces',
          'graph',
          'schema-changes',
          'comparison',
          'rollback-recovery',
          'baseline',
          'adoption',
        ),
        folder(
          'Dialect examples',
          ['dialects', 'dialects/sqlite', 'dialects/postgresql', 'dialects/mysql'].map(page),
        ),
      ]),
      folder(
        'Dynamic Tables',
        [
          'dynamic-models',
          'dynamic-models/quickstart',
          'dynamic-models/operations',
          'dynamic-models/permissions',
        ].map(page),
      ),
    ]),
  ]
  const lintRules = folder('Lint rules', [
    { ...page('reference/lint-rules'), name: 'All rules' },
    ...Object.values(families).map((category) =>
      folder(
        category,
        ruleDirectory
          .filter((rule) => rule.category === category)
          .map((rule) => page('reference/rules/' + rule.slug)),
      ),
    ),
  ])
  function remaining(nodes: Node[]): Node[] {
    const result: Node[] = []
    for (const node of nodes) {
      if (node.type === 'page' && node.url === '/docs/reference/lint-rules') result.push(lintRules)
      else if (node.type === 'page' && pages.has(node.url)) result.push(node)
      if (node.type === 'folder') {
        const nested = remaining(node.children)
        const index = node.index && pages.has(node.index.url) ? node.index : undefined
        if (index || nested.length) result.push({ ...node, index, children: nested })
      }
    }
    return result
  }
  children.push(...remaining(tree.children))
  return { ...tree, children }
}

const loadPage = createServerFn({ method: 'GET' })
  .validator((slugs: string[]) => slugs)
  .middleware([basePathStaticFunctionMiddleware, staticFunctionMiddleware])
  .handler(async ({ data: slugs }) => {
    const slug = slugs.join('/')
    const alias = Object.hasOwn(legacyDocPaths, slug) ? legacyDocPaths[slug] : undefined
    const page = source.getPage(alias ? alias.split('/') : slugs)
    if (!page) throw notFound()

    return {
      pageTree: await source.serializePageTree(documentationTree()),
      path: page.path,
      title: page.data.title,
      description: page.data.description ?? siteDescription,
      route: '/docs' + ((alias ?? slug) ? '/' + (alias ?? slug) : ''),
    }
  })

function DocContent({ path }: { path: string }) {
  const page = docs.getPage(path)
  if (!page) throw notFound()

  const { body: MDX } = page
  const { toc } = use(page.load())
  return (
    <DocsPage toc={toc}>
      <DocsTitle>{page.title}</DocsTitle>
      <DocsDescription>{page.description}</DocsDescription>
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  )
}

function Page() {
  const { pageTree, path } = useFumadocsLoader(Route.useLoaderData())

  return (
    <DocsLayout {...baseOptions()} links={[]} tree={pageTree}>
      <Suspense>
        <DocContent path={path} />
      </Suspense>
    </DocsLayout>
  )
}

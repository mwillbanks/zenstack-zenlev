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
import { source } from '@/lib/source'
import { legacyDocPaths } from '@/lib/doc-paths'
import { pageHead } from '@/lib/site'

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

const loadPage = createServerFn({ method: 'GET' })
  .validator((slugs: string[]) => slugs)
  .middleware([basePathStaticFunctionMiddleware, staticFunctionMiddleware])
  .handler(async ({ data: slugs }) => {
    const slug = slugs.join('/')
    const alias = Object.hasOwn(legacyDocPaths, slug) ? legacyDocPaths[slug] : undefined
    const page = source.getPage(alias ? alias.split('/') : slugs)
    if (!page) throw notFound()

    return {
      pageTree: await source.serializePageTree(source.getPageTree()),
      path: page.path,
      title: page.data.title,
      description:
        page.data.description ?? 'Zenlev documentation for TypeScript database migrations.',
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
    <DocsLayout {...baseOptions()} tree={pageTree}>
      <Suspense>
        <DocContent path={path} />
      </Suspense>
    </DocsLayout>
  )
}

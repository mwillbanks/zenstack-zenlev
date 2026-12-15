import { createFileRoute } from '@tanstack/react-router'
import { HomeLayout } from 'fumadocs-ui/layouts/home'
import { RolloutEditor } from '@/components/rollout/editor'
import { baseOptions } from '@/lib/layout.shared'
import { pageHead, toolkitPages } from '@/lib/site'

const { route, title, description } = toolkitPages[1]

export const Route = createFileRoute('/tools/namespaces')({
  component: NamespacesPage,
  head: () => pageHead(title, description, route, import.meta.env.BASE_URL),
})

function NamespacesPage() {
  return (
    <HomeLayout {...baseOptions()}>
      <RolloutEditor />
    </HomeLayout>
  )
}

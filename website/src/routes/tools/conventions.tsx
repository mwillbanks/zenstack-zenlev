import { createFileRoute } from '@tanstack/react-router'
import { HomeLayout } from 'fumadocs-ui/layouts/home'
import { ConventionsEditor } from '@/components/conventions/editor'
import { baseOptions } from '@/lib/layout.shared'
import { pageHead, toolkitPages } from '@/lib/site'
import '@/components/conventions/editor.css'

const { route, title, description } = toolkitPages[0]

export const Route = createFileRoute('/tools/conventions')({
  component: ConventionsPage,
  head: () => pageHead(title, description, route, import.meta.env.BASE_URL),
})

function ConventionsPage() {
  return (
    <HomeLayout {...baseOptions()}>
      <ConventionsEditor />
    </HomeLayout>
  )
}

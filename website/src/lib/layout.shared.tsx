import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared'
import { ChevronDown, GitBranch, ListChecks } from 'lucide-react'
import { toolkitPages } from './site'

export function baseOptions(): BaseLayoutProps {
  return {
    links: [
      { text: 'Linting', url: '/docs/guides/linting' },
      { text: 'Testing', url: '/docs/guides/testing' },
      { text: 'Migrations', url: '/docs/guides/migrations' },
      { text: 'Agent Skills', url: '/docs/guides/agent-skills' },
      {
        type: 'menu',
        text: (
          <span className="inline-flex items-center gap-1">
            Tools
            <ChevronDown className="hidden in-[header]:block" aria-hidden size={14} />
          </span>
        ),
        items: [
          {
            text: 'Database conventions builder',
            url: toolkitPages[0].route,
            icon: <ListChecks />,
          },
          { text: 'Namespace planner', url: toolkitPages[1].route, icon: <GitBranch /> },
        ],
      },
    ],
    githubUrl: 'https://github.com/mwillbanks/zenstack-zenlev',
    nav: {
      title: (
        <span className="brand">
          <img src={import.meta.env.BASE_URL + 'logo.svg'} width="32" height="32" alt="" />
          Zenlev
        </span>
      ),
    },
  }
}

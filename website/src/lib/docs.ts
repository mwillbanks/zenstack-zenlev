import { defineDocs } from 'fumadocs-mdx/macro'

export const docs = defineDocs({
  dir: 'content/docs',
  docs: { files: ['**/*.mdx', '!**/_skills/**'] },
})

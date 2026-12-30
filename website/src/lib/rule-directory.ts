import { conventionCatalog, recommendedLintConfig } from '../../../src/conventions/catalog'
export const families = {
  naming: 'Naming',
  keys: 'Keys',
  constraints: 'Constraints',
  columns: 'Columns',
  objects: 'Objects',
  postgres: 'PostgreSQL',
  sql: 'SQL',
  zenstack: 'Policies',
  queries: 'Application queries',
}

const legacySlugs: Record<string, string> = {
  'zenlev/queries/allowed-types': 'allowed-query-types',
  'zenlev/queries/no-raw': 'no-raw-queries',
  'zenlev/columns/required': 'required-columns',
  'zenlev/columns/conventions': 'column-conventions',
  'zenlev/objects/restricted': 'restricted-objects',
  'zenlev/objects/security': 'object-security',
  'zenlev/postgres/rls': 'postgres-rls',
  'zenlev/zenstack/policies': 'zenstack-policies',
}
export const ruleDirectory = Object.entries(conventionCatalog.rules)
  .map(([id, rule]) => {
    const [, family, short] = id.split('/')
    const category = families[family as keyof typeof families]
    if (!category || !short) throw new Error('Missing rule category: ' + id)
    const slug = legacySlugs[id] ?? short
    const setting = recommendedLintConfig.rules?.[id] ?? 'off'
    return {
      id,
      slug,
      category,
      description: rule.description,
      level: typeof setting === 'string' ? setting : setting[0],
    }
  })
  .sort((a, b) => a.id.localeCompare(b.id, 'en'))

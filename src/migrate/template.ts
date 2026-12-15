import type { MigrationMeta } from '../types'

export function renderMigrationSource(
  meta: MigrationMeta,
  upBody: string,
  downBody?: string,
): string {
  const source = `import type { MigrationCtx, MigrationMeta } from '@mwillbanks/zenstack-zenlev'\n\nexport const meta = ${JSON.stringify(meta, null, 2)} satisfies MigrationMeta\n\nexport async function up(ctx: MigrationCtx) {\n${upBody}\n}\n`
  if (downBody === undefined) return source
  return source + `\nexport async function down(ctx: MigrationCtx) {\n${downBody}\n}\n`
}

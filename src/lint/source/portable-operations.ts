import type { MigrationOperation, PolicyVariant } from '../operations/types'
import type { LintNode, LintSource } from '../types'
import { identifier, keyword, sourceAt, topLevel, type Token } from './tokens'

const drops: Readonly<Record<string, PolicyVariant>> = {
  table: 'dropTable',
  view: 'dropView',
  trigger: 'dropTrigger',
  index: 'dropIndex',
  database: 'dropDatabase',
  function: 'dropFunction',
}

/** Called only for statements accepted by the dialect parser. */
export function portableOperations(
  text: string,
  tokens: readonly Token[],
  source: LintSource,
  statement: number,
  dialect: string,
  nodes: readonly LintNode[],
) {
  const result: MigrationOperation[] = []
  const alter = keyword(tokens[0], 'ALTER') && keyword(tokens[1], 'TABLE')
  const kind = tokens[1]?.value.toLowerCase() ?? ''
  const guarded = keyword(tokens[2], 'IF') && keyword(tokens[3], 'EXISTS')
  const subject = identifier(tokens, guarded ? 4 : 2)
  if (!subject) return result
  const emit = (
    variant: PolicyVariant,
    objectKind: string,
    item: typeof subject,
    child: number,
    target: number,
    destination?: typeof subject,
  ) => {
    const table =
      objectKind === 'column' || (alter && objectKind === 'index')
        ? subject
        : dialect === 'mysql' && objectKind === 'index' && keyword(tokens[item.end], 'ON')
          ? identifier(tokens, item.end + 1)
          : undefined
    const relation = table ?? item
    const parts = [
      ...(relation.schema
        ? [{ name: relation.schema, spelling: tokens[relation.end - 3]?.text }]
        : []),
      { name: relation.name, spelling: relation.token.text },
    ]
    const column =
      variant === 'addColumn'
        ? nodes.find((node) => node.kind === 'column' && node.name === item.name)
        : undefined
    result.push({
      fact:
        objectKind === 'column'
          ? {
              kind: 'column',
              action:
                variant === 'addColumn'
                  ? 'add'
                  : variant === 'dropColumn'
                    ? 'drop'
                    : variant === 'renameColumn'
                      ? 'rename'
                      : 'alter',
              subtype: variant,
              relation: parts,
              guarded,
              type: column?.type,
              nullable: column?.nullable,
              nullableKnown: column?.nullable !== undefined,
              defaultKnown: variant === 'setDefault' || variant === 'dropDefault' || !!column,
              value:
                variant === 'dropDefault' || (column && column.default === undefined)
                  ? 'absent'
                  : 'unknown',
            }
          : {
              kind: 'object',
              variant,
              objectKind,
              relation: parts,
              guarded,
              cascade: false,
              ...(destination
                ? {
                    destination: [
                      ...(destination.schema
                        ? [
                            {
                              name: destination.schema,
                              spelling: tokens[destination.end - 3]?.text,
                            },
                          ]
                        : parts.slice(0, -1)),
                      { name: destination.name, spelling: destination.token.text },
                    ],
                  }
                : {}),
            },
      order: [0, 0, 0, statement, child, target],
      continuity: statement || child || target ? 'same' : 'new',
      provenance: 'sql',
      anchor: {
        kind: objectKind,
        dialect,
        name: item.name,
        schema: relation.schema,
        table: table?.name,
        action: variant.startsWith('drop') ? 'drop' : 'alter',
        origin: 'sql',
        spelling: item.token.text,
        quoted: item.token.quoted,
        source: sourceAt(source, text, item.token.start, item.token.end),
      },
    })
  }
  if (keyword(tokens[0], 'DROP') && drops[kind]) {
    let item: ReturnType<typeof identifier> = subject
    for (let target = 0; item; target++) {
      emit(drops[kind], kind, item, 0, target)
      item = keyword(tokens[item.end], ',') ? identifier(tokens, item.end + 1) : undefined
    }
  } else if (alter) {
    const tail = topLevel(tokens.slice(subject.end))
    const starts = [0, ...tail.flatMap((t, i) => (keyword(t, ',') ? [i + 1] : []))]
    for (const [child, i] of starts.entries()) {
      const word = tail[i]
      const next = tail[i + 1]
      if (keyword(word, 'RENAME') && (keyword(next, 'TO') || keyword(next, 'AS'))) {
        const destination = identifier(tokens, tokens.indexOf(next!) + 1)
        if (destination) emit('renameTable', 'table', subject, child, 0, destination)
        continue
      }
      if (
        dialect === 'mysql' &&
        keyword(word, 'DROP') &&
        (keyword(next, 'INDEX') || keyword(next, 'KEY'))
      ) {
        const index = identifier(tail, i + 2)
        if (index) emit('dropIndex', 'index', index, child, 0)
        continue
      }
      if (
        ['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'KEY', 'INDEX', 'FOREIGN', 'PARTITION'].some(
          (k) => keyword(next, k),
        )
      )
        continue
      const start = i + (keyword(next, 'COLUMN') ? 2 : 1)
      const item = identifier(tail, start)
      if (!item) continue
      if (keyword(word, 'ADD')) emit('addColumn', 'column', item, child, 0)
      else if (keyword(word, 'DROP')) emit('dropColumn', 'column', item, child, 0)
      else if (keyword(word, 'RENAME') && keyword(tail[item.end], 'TO'))
        emit('renameColumn', 'column', item, child, 0)
      else if (keyword(word, 'ALTER') && keyword(tail[item.end + 1], 'DEFAULT'))
        emit(
          keyword(tail[item.end], 'SET') ? 'setDefault' : 'dropDefault',
          'column',
          item,
          child,
          0,
        )
    }
  }
  return result
}

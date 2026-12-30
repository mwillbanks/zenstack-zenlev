import type { Kysely } from 'kysely'
import type { Environment } from '../types'
import type { MigrationOperation } from './operations/types'

export interface LintSource {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly endLine?: number
  readonly endColumn?: number
  readonly fingerprint?: string
  /** Hash of an independently inspected source fragment, when available. */
  readonly localFingerprint?: string
}

export interface LintGap {
  readonly message: string
  readonly source?: LintSource | undefined
  readonly identity?: string | undefined
  readonly objectKind?: string | undefined
}

export interface LintNode {
  readonly kind: string
  readonly name: string
  readonly dialect?: string | undefined
  readonly schema?: string | undefined
  readonly table?: string | undefined
  readonly identity?: string | undefined
  readonly source?: LintSource | undefined
  readonly origin: 'zmodel' | 'sql' | 'migration' | 'catalog' | 'application'
  readonly action?:
    | undefined
    | 'create'
    | 'replace'
    | 'alter'
    | 'drop'
    | 'call'
    | 'rename'
    | 'enable'
    | 'disable'
    | 'force'
    | 'no-force'
  readonly logicalName?: string | undefined
  /** Name before a rename, when the node records one. */
  readonly previousName?: string | undefined
  readonly spelling?: string | undefined
  readonly quoted?: boolean | undefined
  readonly generated?: boolean | undefined
  readonly explicit?: boolean | undefined
  readonly nameKnown?: boolean | undefined
  readonly checksKnown?: boolean | undefined
  readonly constraintOnly?: boolean | undefined
  readonly columns?: readonly string[] | undefined
  readonly type?: string | undefined
  readonly default?: string | undefined
  readonly nullable?: boolean | undefined
  readonly sequential?: boolean | undefined
  readonly unique?: boolean | undefined
  readonly targetTable?: string | undefined
  readonly targetSchema?: string | undefined
  readonly targetColumns?: readonly string[] | undefined
  readonly signature?: string | undefined
  readonly language?: string | undefined
  readonly security?: string | undefined
  readonly searchPath?: readonly string[] | undefined
  readonly partial?: boolean | undefined
  readonly nullsNotDistinct?: boolean | undefined
  readonly indexType?: string | undefined
  readonly columnsKnown?: boolean | undefined
  readonly command?: string | undefined
  readonly roles?: readonly string[] | undefined
  readonly using?: string | null | undefined
  readonly check?: string | null | undefined
  readonly enabled?: boolean | undefined
  readonly forced?: boolean | undefined
  readonly permissive?: boolean | undefined
}

export interface LintInput {
  /** Digest of the generated statement, including slots without operation facts. */
  readonly statementFingerprint?: string
  /** The producer cannot prove continuity beyond the final operation. */
  readonly interrupted?: boolean
  readonly operations?: readonly MigrationOperation[]
  readonly dialect?: string | undefined
  readonly defaultSchema?: string | undefined
  readonly nodes: readonly LintNode[]
  readonly gaps: readonly LintGap[]
  readonly capabilities?: readonly string[] | undefined
  readonly trustedSinkUses?: readonly LintTrustedSinkUse[] | undefined
}

export interface LintReport {
  readonly node: LintNode
  readonly anchor?: LintNode | undefined
  readonly messageId: string
  readonly data?: Readonly<Record<string, string | number>>
}

export interface LintRuleContext {
  readonly options: readonly unknown[]
  readonly nodes: readonly LintNode[]
  readonly history?: readonly LintNode[]
  readonly capabilities: readonly string[]
  report(report: LintReport): void
  gap(message: string, node?: LintNode, anchor?: LintNode): void
}

export type LintVisitors = Readonly<Record<string, (node: LintNode) => void>>

export interface LintRule {
  readonly meta: {
    readonly schema?: readonly object[]
    readonly messages: Readonly<Record<string, string>>
    readonly description?: string
  }
  create(context: LintRuleContext): LintVisitors
}

export interface LintRulePlugin {
  readonly meta: { readonly name: string }
  readonly rules: Readonly<Record<string, LintRule>>
}

export type LintPluginSpecifier =
  string | { readonly name?: string; readonly specifier: string } | LintRulePlugin
export type LintSeverity = 'off' | 'warn' | 'error'
export type LintRuleSetting = LintSeverity | readonly [LintSeverity, ...unknown[]]
export type LintRuleSettings = Readonly<Record<string, LintRuleSetting>>

export interface LintSelector {
  readonly files?: readonly string[]
  readonly kinds?: readonly string[]
  readonly origins?: readonly LintNode['origin'][]
  readonly dialects?: readonly string[]
  readonly identities?: readonly string[]
}

export interface LintOverride extends LintSelector {
  readonly rules: LintRuleSettings
}

export interface LintException {
  readonly ruleId: string
  readonly reason: string
  readonly identity?: string
  readonly fingerprint?: string
}

/** A third-party export that receives a database client by design. */
export interface LintTrustedSink {
  readonly module: string
  readonly export: string
  readonly reason: string
}

export interface LintTrustedSinkUse extends LintTrustedSink {
  readonly source: LintSource
}

export interface LintCatalogContext {
  readonly physical: Kysely<any>
  readonly dialect: string
  readonly namespaces?: readonly string[] | undefined
}

export interface LintCatalogProvider {
  readonly dialect: string
  connect?(
    environment: Environment,
  ):
    | { readonly physical: Kysely<any>; dispose(): void | Promise<void> }
    | Promise<{ readonly physical: Kysely<any>; dispose(): void | Promise<void> }>
  read(context: LintCatalogContext): LintInput | Promise<LintInput>
}

export interface LintConfig {
  readonly targetVersion?: string
  readonly presets?: readonly string[]
  readonly rules?: LintRuleSettings
  readonly dialect?: string
  readonly zmodel?: boolean
  readonly migrations?: boolean
  readonly sql?: readonly string[]
  readonly source?: readonly string[]
  readonly namespaces?: readonly string[]
  readonly overrides?: readonly LintOverride[]
  readonly plugins?: readonly LintPluginSpecifier[]
  readonly exceptions?: readonly LintException[]
  readonly trustedSinks?: readonly LintTrustedSink[]
  readonly catalog?: LintCatalogProvider
}

export interface LintOptions {
  readonly live?: boolean
  readonly maxWarnings?: number
}

export interface LintDiagnostic extends LintGap {
  readonly ruleId: string
  readonly severity: Exclude<LintSeverity, 'off'>
  readonly fingerprint?: string
}

export interface LintCoverageGap extends LintGap {
  readonly ruleId: string
  readonly fingerprint: string
}

export interface LintResult {
  readonly status: 'ok' | 'failed'
  readonly diagnostics: readonly LintDiagnostic[]
  readonly coverage: {
    readonly capabilities: readonly string[]
    readonly gaps: readonly LintCoverageGap[]
  }
  readonly suppressed: number
  readonly staleExceptions: readonly LintException[]
  readonly trustedSinkUses: readonly LintTrustedSinkUse[]
  readonly staleTrustedSinks: readonly LintTrustedSink[]
  readonly files: number
}

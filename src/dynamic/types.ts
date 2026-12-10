import type { ClientOptions } from '@zenstackhq/orm'
import type { SchemaDef } from '@zenstackhq/orm/schema'
import type { Kysely } from 'kysely'
import type { WriteDiagnostic } from '../plugins'
import type { ApplyResult, Environment } from '../types'

export type DynamicScope = { kind: 'shared' } | { kind: 'tenant'; owner: string }

export interface DynamicModelKey {
  readonly name: string
  readonly scope: DynamicScope
}

export interface DynamicField {
  readonly type: 'String' | 'Int' | 'Boolean' | 'DateTime'
  readonly nullable?: boolean
}

export interface DynamicRelation {
  readonly name: string
  readonly target:
    | { readonly kind: 'static'; readonly model: string }
    | { readonly kind: 'dynamic'; readonly key: DynamicModelKey }
  readonly fields?: readonly string[]
  readonly references?: readonly string[]
}

export type DynamicModelSpec = {
  readonly fields: Readonly<Record<string, DynamicField>>
  readonly indexes?: readonly (readonly string[])[]
  readonly namedIndexes?: Readonly<Record<string, DynamicIndex>>
  readonly relations?: readonly DynamicRelation[]
} & ({ readonly kind: 'standalone' } | { readonly kind: 'delegate'; readonly base: string })

export interface DynamicDefinition {
  readonly key: DynamicModelKey
  readonly spec: DynamicModelSpec
  readonly modelName: string
  readonly tableName: string
  /** Physical names pinned when this definition was published or staged. */
  readonly storageNames?: {
    readonly columns: Readonly<Record<string, string>>
    readonly indexes: Readonly<Record<string, string>>
    readonly foreignKeys: Readonly<Record<string, string>>
    readonly primaryKey?: string
    readonly delegateForeignKey?: string
  }
}

export type Retention = 'retain' | 'destroy'

export interface DynamicRetention {
  readonly default?: Retention
  readonly table?: Retention
  readonly column?: Retention
}

export interface DynamicMutationOptions {
  readonly retention?: DynamicRetention
}

export interface DynamicModelRef {
  readonly name: string
  readonly owner?: string
}

export interface DynamicIndex {
  readonly fields: readonly string[]
}

type DynamicModelKind =
  | { readonly kind: 'standalone'; readonly base?: never }
  | { readonly kind: 'delegate'; readonly base: string }

export type DynamicModelCreate = DynamicModelRef & DynamicModelKind
export type DynamicModelJSON = DynamicModelCreate & {
  readonly fields: Readonly<Record<string, DynamicField>>
  readonly indexes?: Readonly<Record<string, DynamicIndex>>
  readonly relations?: readonly DynamicRelation[]
}

export interface DynamicPublication {
  readonly id: string
  readonly key: DynamicModelKey
  readonly environment: string
}

export interface DynamicModelWrite {
  save(): Promise<readonly DynamicPublication[]>
  apply(): Promise<DynamicSyncResult>
}

export interface DynamicModelBuilder extends DynamicModelWrite {
  addField(name: string, options: DynamicField): this
  alterField(name: string, options: Partial<DynamicField>): this
  dropField(name: string): this
  addIndex(name: string, options: DynamicIndex): this
  alterIndex(name: string, options: DynamicIndex): this
  dropIndex(name: string): this
  addRelation(name: string, options: Omit<DynamicRelation, 'name'>): this
  alterRelation(name: string, options: Omit<DynamicRelation, 'name'>): this
  dropRelation(name: string): this
}

export interface DynamicModelPublisher {
  create(model: DynamicModelCreate): DynamicModelBuilder
  alter(model: DynamicModelRef, options?: DynamicMutationOptions): DynamicModelBuilder
  drop(model: DynamicModelRef, options?: DynamicMutationOptions): DynamicModelWrite
  fromJSON(input: unknown): Pick<DynamicModelWrite, 'save'> & { sync(): Promise<DynamicSyncResult> }
  sync(): Promise<DynamicSyncResult>
  push(): Promise<DynamicSyncResult>
}

export interface DynamicActor {
  readonly id: string
  readonly shared?: boolean
  readonly owners?: readonly string[]
}

export interface DynamicChange {
  readonly kind: string
  readonly table: string
  readonly operations?: readonly string[]
  readonly columns?: readonly string[]
  readonly retention?: Retention
  readonly archive?: string
  readonly sql?: readonly string[]
}

export interface DynamicModelPlan {
  readonly id: string
  readonly revision: number
  readonly migrationId: string
  readonly namespace: string
  readonly environment: string
  readonly changes: readonly DynamicChange[]
  readonly diagnostics?: readonly WriteDiagnostic[]
}

export interface DynamicRevision {
  readonly id: string
  readonly revision: number
}

export interface DynamicSyncResult {
  readonly status: 'ok' | 'blocked' | 'failed' | 'partial'
  readonly applied: readonly DynamicModelPlan[]
  readonly recreated: readonly DynamicModelKey[]
  readonly remaining: readonly DynamicPublication[]
  readonly issues: readonly {
    readonly message: string
    readonly key?: DynamicModelKey
    readonly plan?: DynamicModelPlan
    readonly result?: ApplyResult
  }[]
}

export interface DynamicStatus {
  readonly revision: number
  readonly definitions: readonly DynamicDefinition[]
  readonly pending: readonly DynamicModelPlan[]
  readonly saved: readonly DynamicPublication[]
  readonly fenced?: string
}

export interface DynamicVerification {
  readonly ready: boolean
  readonly revision: number
  readonly pending: readonly DynamicModelPlan[]
  readonly saved: readonly DynamicPublication[]
  readonly fenced?: string
  readonly ledgerIssues: readonly { readonly migrationId: string; readonly attemptId?: string }[]
  readonly drift: readonly {
    readonly table: string
    readonly reason: 'missing' | 'shape-mismatch'
  }[]
}

export interface DynamicRecovery extends DynamicRevision {
  readonly evidence: string
  readonly attemptId: string
  readonly mode?: 'retry' | 'complete-retention'
}

export interface DynamicModelsConfig {
  readonly schema?: string
  readonly tableName?: string
  readonly namespace?: string
  readonly bases?: readonly string[]
  /** Static ZModel names allowed as relation targets, or '*' for any supported static model. */
  readonly relationTargets?: readonly string[] | '*'
  readonly dependsOn?: readonly string[]
  readonly retention?: DynamicRetention
  readonly policies?: (definition: Readonly<DynamicDefinition>) => readonly string[]
  readonly postgresRls?: {
    readonly migrate: (context: {
      readonly env: Environment
      readonly db: Kysely<any>
      /** An empty replacement is being provisioned; previous is absent as on initial creation. */
      readonly repair?: true
      readonly previous?: DynamicDefinition
      readonly next?: DynamicDefinition
      readonly changes: readonly DynamicChange[]
    }) => Promise<void>
    readonly bind?: (db: Kysely<any>, auth: unknown) => Promise<void>
  }
  /** Supply the application's data-role dialect and its usual ZenStack client options. */
  readonly clientOptions?: (schema: SchemaDef, env: Environment) => ClientOptions<SchemaDef>
}

export interface DynamicDelegate {
  findMany(args?: Record<string, unknown>): Promise<Record<string, unknown>[]>
  findFirst(args?: Record<string, unknown>): Promise<Record<string, unknown> | null>
  findUnique(args: Record<string, unknown>): Promise<Record<string, unknown> | null>
  create(args: { readonly data: Record<string, unknown> }): Promise<Record<string, unknown>>
  update(args: {
    readonly where: Record<string, unknown>
    readonly data: Record<string, unknown>
  }): Promise<Record<string, unknown>>
  delete(args: { readonly where: Record<string, unknown> }): Promise<Record<string, unknown>>
}

export type DynamicClient = Readonly<Record<string, DynamicDelegate>> & {
  getDynamicModel(key: DynamicModelKey): DynamicDelegate
}

export interface DynamicModelAdmin extends DynamicModelPublisher {
  createDynamicModel(key: DynamicModelKey, spec: DynamicModelSpec): Promise<DynamicModelPlan>
  updateDynamicModel(
    key: DynamicModelKey,
    spec: DynamicModelSpec,
    options?: DynamicMutationOptions,
  ): Promise<DynamicModelPlan>
  deleteDynamicModel(
    key: DynamicModelKey,
    options?: DynamicMutationOptions,
  ): Promise<DynamicModelPlan>
  apply(revision: DynamicRevision): Promise<ApplyResult>
  recover(options: DynamicRecovery): Promise<ApplyResult>
  status(): Promise<DynamicStatus>
  withClient<T>(auth: unknown, run: (client: DynamicClient) => PromiseLike<T> | T): Promise<T>
}

export interface DynamicModels extends DynamicModelAdmin {
  init(): Promise<void>
  /** Check pending revisions, the migration ledger, and active physical tables without writing. */
  verify(): Promise<DynamicVerification>
  forActor(actor: DynamicActor): DynamicModelAdmin
}

import type { ZenlevSettings } from '../types'

/** Explicit migration inputs. Project connection discovery is intentionally unavailable. */
export type TestMigrationConfig = Pick<
  ZenlevSettings,
  'cwd' | 'env' | 'migrationsDir' | 'store' | 'namespaces' | 'hashing' | 'plugins'
>

export type TestBootstrap =
  | { readonly mode: 'schema'; readonly zmodel: string; readonly cwd?: string }
  | {
      readonly mode: 'migrations'
      readonly config: TestMigrationConfig
      readonly parityZmodel?: string
      /** Constraint names ZModel cannot express that parity accepts without a warning. */
      readonly parityAcceptedConstraints?: readonly string[]
    }

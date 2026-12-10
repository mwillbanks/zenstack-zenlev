import { sql } from 'kysely'
import { openNative, type NativeBackend, type ProvisionedDatabase } from './native'

export type { ProvisionedDatabase } from './native'

/** Only a fresh application catalog can become an owned PostgreSQL test target. */
export function openPostgres(
  provision: () => Promise<ProvisionedDatabase>,
): Promise<NativeBackend> {
  return openNative(provision, async (db) => {
    const { rows } = await sql<{ identity: string }>`
      SELECT identity FROM (
        SELECT 'relation ' || n.nspname || '.' || c.relname AS identity
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
          )
        UNION ALL
        SELECT 'routine ' || n.nspname || '.' || p.proname
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
          )
        UNION ALL
        SELECT 'type ' || n.nspname || '.' || t.typname
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND t.typrelid = 0 AND t.typelem = 0
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e'
          )
        UNION ALL
        SELECT 'schema ' || n.nspname FROM pg_namespace n
        WHERE n.nspname NOT IN ('public', 'information_schema') AND n.nspname !~ '^pg_'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e'
          )
        UNION ALL
        SELECT 'collation ' || n.nspname || '.' || c.collname
        FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_collation'::regclass AND d.objid = c.oid AND d.deptype = 'e'
          )
        UNION ALL
        SELECT 'event trigger ' || e.evtname FROM pg_event_trigger e
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_event_trigger'::regclass AND d.objid = e.oid AND d.deptype = 'e'
        )
        UNION ALL
        SELECT 'large object ' || m.oid::text FROM pg_largeobject_metadata m
        UNION ALL
        SELECT 'foreign data wrapper ' || f.fdwname FROM pg_foreign_data_wrapper f
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_foreign_data_wrapper'::regclass AND d.objid = f.oid AND d.deptype = 'e'
        )
        UNION ALL
        SELECT 'foreign server ' || s.srvname FROM pg_foreign_server s
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_foreign_server'::regclass AND d.objid = s.oid AND d.deptype = 'e'
        )
        UNION ALL
        SELECT 'publication ' || p.pubname FROM pg_publication p
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_publication'::regclass AND d.objid = p.oid AND d.deptype = 'e'
        )
        UNION ALL
        SELECT 'subscription ' || s.subname FROM pg_subscription s
        WHERE s.subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_subscription'::regclass AND d.objid = s.oid AND d.deptype = 'e'
          )
      ) objects LIMIT 1
    `.execute(db)
    if (rows.length) throw new Error('PostgreSQL test target is not empty: ' + rows[0]!.identity)
  })
}

import { sql } from 'kysely'
import { openNative, type NativeBackend, type ProvisionedDatabase } from './native'

export type { ProvisionedDatabase } from './native'

/** Only a fresh application catalog can become an owned PostgreSQL test target. */
export function openPostgres(
  provision: () => Promise<ProvisionedDatabase>,
): Promise<NativeBackend> {
  return openNative(provision, async (db) => {
    const { rows } = await sql<{ identity: string }>`
      WITH RECURSIVE extension_owned(classid, objid) AS (
        SELECT classid, objid FROM pg_catalog.pg_depend WHERE deptype = 'e'
        UNION
        SELECT d.classid, d.objid
        FROM extension_owned e
        JOIN pg_catalog.pg_depend d ON d.refclassid = e.classid AND d.refobjid = e.objid
        WHERE d.deptype = 'i'
           OR (d.deptype = 'a' AND d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass)
           OR (d.deptype = 'a' AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
               AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = d.objid AND c.relkind = 'S'))
      )
      SELECT candidate.identity FROM (
          SELECT 'pg_catalog.pg_class'::pg_catalog.regclass AS classid, c.oid,
            'relation ' || n.nspname || '.' || c.relname AS identity
          FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname !~ '^pg_(temp|toast)'
          UNION ALL
          SELECT 'pg_catalog.pg_proc'::pg_catalog.regclass, p.oid, 'routine ' || n.nspname || '.' || p.proname
          FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname !~ '^pg_(temp|toast)'
          UNION ALL
          SELECT 'pg_catalog.pg_type'::pg_catalog.regclass, t.oid, 'type ' || n.nspname || '.' || t.typname
          FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname !~ '^pg_(temp|toast)' AND t.typrelid = 0 AND t.typelem = 0
          UNION ALL
          SELECT 'pg_catalog.pg_namespace'::pg_catalog.regclass, n.oid, 'schema ' || n.nspname
          FROM pg_catalog.pg_namespace n
          WHERE n.nspname <> 'public' AND n.nspname !~ '^pg_(temp|toast)'
          UNION ALL
          SELECT 'pg_catalog.pg_collation'::pg_catalog.regclass, c.oid, 'collation ' || n.nspname || '.' || c.collname
          FROM pg_catalog.pg_collation c JOIN pg_catalog.pg_namespace n ON n.oid = c.collnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_operator'::pg_catalog.regclass, o.oid,
            'operator ' || n.nspname || '.' || o.oprname
          FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_cast'::pg_catalog.regclass, c.oid,
            'cast ' || c.castsource::pg_catalog.regtype::text || ' to ' || c.casttarget::pg_catalog.regtype::text
          FROM pg_catalog.pg_cast c
          UNION ALL
          SELECT 'pg_catalog.pg_conversion'::pg_catalog.regclass, c.oid,
            'conversion ' || n.nspname || '.' || c.conname
          FROM pg_catalog.pg_conversion c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
          UNION ALL
          SELECT 'pg_catalog.pg_ts_config'::pg_catalog.regclass, c.oid,
            'text search configuration ' || n.nspname || '.' || c.cfgname
          FROM pg_catalog.pg_ts_config c JOIN pg_catalog.pg_namespace n ON n.oid = c.cfgnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_ts_dict'::pg_catalog.regclass, d.oid,
            'text search dictionary ' || n.nspname || '.' || d.dictname
          FROM pg_catalog.pg_ts_dict d JOIN pg_catalog.pg_namespace n ON n.oid = d.dictnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_ts_parser'::pg_catalog.regclass, p.oid,
            'text search parser ' || n.nspname || '.' || p.prsname
          FROM pg_catalog.pg_ts_parser p JOIN pg_catalog.pg_namespace n ON n.oid = p.prsnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_ts_template'::pg_catalog.regclass, t.oid,
            'text search template ' || n.nspname || '.' || t.tmplname
          FROM pg_catalog.pg_ts_template t JOIN pg_catalog.pg_namespace n ON n.oid = t.tmplnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_opclass'::pg_catalog.regclass, c.oid,
            'operator class ' || n.nspname || '.' || c.opcname
          FROM pg_catalog.pg_opclass c JOIN pg_catalog.pg_namespace n ON n.oid = c.opcnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_opfamily'::pg_catalog.regclass, f.oid,
            'operator family ' || n.nspname || '.' || f.opfname
          FROM pg_catalog.pg_opfamily f JOIN pg_catalog.pg_namespace n ON n.oid = f.opfnamespace
          UNION ALL
          SELECT 'pg_catalog.pg_language'::pg_catalog.regclass, l.oid, 'language ' || l.lanname FROM pg_catalog.pg_language l
          UNION ALL
          SELECT 'pg_catalog.pg_am'::pg_catalog.regclass, a.oid, 'access method ' || a.amname FROM pg_catalog.pg_am a
          UNION ALL
          SELECT 'pg_catalog.pg_transform'::pg_catalog.regclass, t.oid,
            'transform ' || t.trftype::pg_catalog.regtype::text || ' for ' || l.lanname
          FROM pg_catalog.pg_transform t JOIN pg_catalog.pg_language l ON l.oid = t.trflang
          UNION ALL
          SELECT 'pg_catalog.pg_default_acl'::pg_catalog.regclass, a.oid,
            'default privileges for ' || a.defaclrole::pg_catalog.regrole::text
          FROM pg_catalog.pg_default_acl a
          UNION ALL
          SELECT 'pg_catalog.pg_user_mapping'::pg_catalog.regclass, m.umid, 'user mapping for ' || m.usename
          FROM pg_catalog.pg_user_mappings m
          UNION ALL
          SELECT 'pg_catalog.pg_event_trigger'::pg_catalog.regclass, e.oid, 'event trigger ' || e.evtname
          FROM pg_catalog.pg_event_trigger e
          UNION ALL
          SELECT 'pg_catalog.pg_foreign_data_wrapper'::pg_catalog.regclass, f.oid,
            'foreign data wrapper ' || f.fdwname
          FROM pg_catalog.pg_foreign_data_wrapper f
          UNION ALL
          SELECT 'pg_catalog.pg_foreign_server'::pg_catalog.regclass, s.oid, 'foreign server ' || s.srvname
          FROM pg_catalog.pg_foreign_server s
          UNION ALL
          SELECT 'pg_catalog.pg_publication'::pg_catalog.regclass, p.oid, 'publication ' || p.pubname
          FROM pg_catalog.pg_publication p
          UNION ALL
          SELECT 'pg_catalog.pg_subscription'::pg_catalog.regclass, s.oid, 'subscription ' || s.subname
          FROM pg_catalog.pg_subscription s
          WHERE s.subdbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
          UNION ALL
          SELECT 'pg_catalog.pg_largeobject'::pg_catalog.regclass, m.oid, 'large object ' || m.oid::text
          FROM pg_catalog.pg_largeobject_metadata m
        ) candidate
      -- PostgreSQL assigns normal user objects OIDs starting at FirstNormalObjectId.
      -- A caller can explicitly choose a lower OID for a large object.
      WHERE (candidate.oid >= 16384 OR candidate.classid = 'pg_catalog.pg_largeobject'::pg_catalog.regclass)
        AND NOT EXISTS (
          SELECT 1 FROM extension_owned e
          WHERE e.classid = candidate.classid AND e.objid = candidate.oid
        )
      LIMIT 1
    `.execute(db)
    if (rows.length) throw new Error('PostgreSQL test target is not empty: ' + rows[0]!.identity)
  })
}

const rules = {
  'zenlev/objects/operation-policy': 'warn',
  'zenlev/postgres/access-change': 'warn',
  'zenlev/postgres/option-change': 'warn',
} as const
export const safetyLint = {
  presets: ['migration-safety'],
  rules,
  zmodel: false,
  migrations: false,
  sql: ['changes.sql'],
}
export const matrixSql = `BEGIN;
BEGIN;
CREATE INDEX CONCURRENTLY i ON items(id);
COMMIT;
CREATE INDEX ix ON items(id);
VACUUM FULL items;
ALTER TABLE parent DETACH PARTITION child;
CREATE TABLE t(id serial, x int, CONSTRAINT f FOREIGN KEY(x) REFERENCES u);
INSERT INTO t VALUES(1,2);
ALTER TABLE t ADD y text NOT NULL;
ALTER TABLE t ADD z text DEFAULT random();
ALTER TABLE t ADD CHECK(x>0);
ALTER TABLE t ADD UNIQUE(x);
ALTER TABLE t DROP CONSTRAINT f;
CREATE DOMAIN d AS int CHECK(VALUE>0);
ALTER TYPE color ADD VALUE 'green';
CREATE TABLE xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx(a int);
WITH c(x) AS (SELECT 1) SELECT y FROM c;
UPDATE t SET x=1,x=2;
DROP TABLE t;
GRANT SELECT ON u TO reader;
ALTER ROLE reader SET work_mem = '3MB'`
export const invalidSql = "SELECT 'private_safety_literal' FROM"
export const matrixLint = {
  ...safetyLint,
  dialect: 'postgresql',
  targetVersion: '16',
  sql: ['changes.sql', 'invalid.sql'],
}
export const safetyIds = [
  'postgres/transaction-scope',
  'postgres/index-concurrency',
  'postgres/lock-budget',
  'postgres/statement-budget',
  'postgres/transaction-balance',
  'postgres/partition-concurrency',
  'postgres/maintenance-lock',
  'postgres/column-rewrite',
  'postgres/constraint-scan',
  'columns/required-addition',
  'postgres/unique-build',
  'postgres/domain-validation',
  'constraints/write-tightening',
  'constraints/foreign-key-removal',
  'objects/operation-policy',
  'postgres/access-change',
  'postgres/option-change',
  'columns/type-preference',
  'postgres/identity-generation',
  'sql/retry-safety',
  'postgres/enum-position',
  'sql/authored-qualification',
  'sql/identifier-limit',
  'sql/invalid-syntax',
  'sql/invalid-reference',
  'sql/repeated-assignment',
]
  .map((id) => 'zenlev/' + id)
  .sort()

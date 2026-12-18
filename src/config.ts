import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ClientFactory, HashAlgorithm, ZenlevConfig } from './types'
import { validateDynamicConfig } from './dynamic/definition'

const configNames = ['zenlev.config.ts', 'zenlev.config.js', 'zenlev.config.json']
const nested = [
  'store',
  'namespaces',
  'environments',
  'diff',
  'hashing',
  'telemetry',
  'lint',
  'dynamicModels',
] as const
const connectionKeys = ['adapter', 'client', 'createClient', 'clientModule'] as const
const algorithms: readonly HashAlgorithm[] = ['sha256', 'sha512', 'sha1', 'md5']

type Layer = Record<string, unknown>

export type ResolvedProjectConfig = ZenlevConfig & {
  readonly cwd: string
  readonly env: string
  readonly migrationsDir: string
  readonly lintPluginBase?: string
}

function object(value: unknown, label: string): Layer {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(label + ' must be an object')
  }
  return value as Layer
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function implicitConfig(cwd: string): Promise<string | undefined> {
  for (const name of configNames) {
    const path = resolve(cwd, name)
    if (await isFile(path)) return path
  }
}

async function packageLayer(path: string): Promise<Layer> {
  if (!(await isFile(path))) return {}
  const manifest = object(await Bun.file(path).json(), 'package.json')
  return manifest.zenlev === undefined ? {} : object(manifest.zenlev, 'package.json zenlev')
}

async function dedicatedLayer(path: string): Promise<Layer> {
  if (!(await isFile(path))) throw new Error('Zenlev config file not found: ' + path)
  if (path.endsWith('.json')) return object(await Bun.file(path).json(), path)
  if (!path.endsWith('.js') && !path.endsWith('.ts')) {
    throw new Error('Zenlev config must use .ts, .js, or .json: ' + path)
  }
  const namespace: { default?: unknown } = await import(pathToFileURL(path).href)
  return object(namespace.default, path + ' default export')
}

function merge(base: Layer, override: Layer): Layer {
  const merged = { ...base, ...override }
  for (const group of nested) {
    if (base[group] === undefined && override[group] === undefined) continue
    const low = object(base[group] ?? {}, group)
    const high = object(override[group] ?? {}, group)
    merged[group] = { ...low, ...high }
    if (group === 'dynamicModels') {
      for (const setting of ['postgresRls', 'retention'] as const) {
        if (low[setting] === undefined && high[setting] === undefined) continue
        merged[group] = {
          ...object(merged[group], group),
          [setting]: {
            ...object(low[setting] ?? {}, 'dynamicModels.' + setting),
            ...object(high[setting] ?? {}, 'dynamicModels.' + setting),
          },
        }
      }
    }
    if (group === 'lint' && (low.rules !== undefined || high.rules !== undefined)) {
      merged[group] = {
        ...low,
        ...high,
        rules: {
          ...object(low.rules ?? {}, 'lint.rules'),
          ...object(high.rules ?? {}, 'lint.rules'),
        },
      }
    }
    if (
      group === 'telemetry' &&
      (low.opentelemetry !== undefined || high.opentelemetry !== undefined)
    ) {
      merged[group] = {
        opentelemetry: {
          ...object(low.opentelemetry ?? {}, 'opentelemetry'),
          ...object(high.opentelemetry ?? {}, 'opentelemetry'),
        },
      }
    }
  }
  if (connectionKeys.some((key) => override[key] !== undefined)) {
    for (const key of connectionKeys) {
      if (override[key] === undefined) delete merged[key]
    }
  }
  return merged
}

function validate(settings: Layer): void {
  for (const key of ['cwd', 'env', 'migrationsDir', 'schema'] as const) {
    const value = settings[key]
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError(key + ' must be a nonempty string')
    }
  }
  const hashing = object(settings.hashing ?? {}, 'hashing')
  if (hashing.algorithm !== undefined && !algorithms.includes(hashing.algorithm as HashAlgorithm)) {
    throw new TypeError('Unsupported hash algorithm: ' + String(hashing.algorithm))
  }
  if (
    hashing.normalizeLineEndings !== undefined &&
    typeof hashing.normalizeLineEndings !== 'boolean'
  ) {
    throw new TypeError('hashing.normalizeLineEndings must be a boolean')
  }
  const diff = object(settings.diff ?? {}, 'diff')
  if (diff.excludeViews !== undefined && typeof diff.excludeViews !== 'boolean') {
    throw new TypeError('diff.excludeViews must be a boolean')
  }
  const telemetry = object(settings.telemetry ?? {}, 'telemetry')
  const otel = object(telemetry.opentelemetry ?? {}, 'telemetry.opentelemetry')
  if (otel.enabled !== undefined && typeof otel.enabled !== 'boolean') {
    throw new TypeError('telemetry.opentelemetry.enabled must be a boolean')
  }
  if (otel.exporter !== undefined && otel.exporter !== 'console' && otel.exporter !== 'otlp') {
    throw new TypeError('telemetry.opentelemetry.exporter must be console or otlp')
  }
  if (settings.clientModule !== undefined && typeof settings.clientModule !== 'string') {
    throw new TypeError('clientModule must be a project module path')
  }
  const store = object(settings.store ?? {}, 'store')
  if (
    store.location !== undefined &&
    store.location !== 'schema' &&
    store.location !== 'database' &&
    store.location !== 'table'
  ) {
    throw new TypeError('store.location must be schema, database, or table')
  }
  for (const field of ['schemaName', 'databaseName', 'tableName', 'lockTableName'] as const) {
    if (store[field] !== undefined && typeof store[field] !== 'string') {
      throw new TypeError('store.' + field + ' must be a string')
    }
  }
  const lint = object(settings.lint ?? {}, 'lint')
  if (lint.plugins !== undefined && !Array.isArray(lint.plugins)) {
    throw new TypeError('lint.plugins must be an array')
  }
  if (lint.catalog !== undefined) object(lint.catalog, 'lint.catalog')
  const namespaces = object(settings.namespaces ?? {}, 'namespaces')
  for (const [name, value] of Object.entries(namespaces)) {
    const namespace = object(value, 'namespaces.' + name)
    if (namespace.description !== undefined && typeof namespace.description !== 'string') {
      throw new TypeError('namespaces.' + name + '.description must be a string')
    }
  }
  const environments = object(settings.environments ?? {}, 'environments')
  for (const [name, value] of Object.entries(environments)) {
    const environment = object(value, 'environments.' + name)
    if (environment.allowReset !== undefined && typeof environment.allowReset !== 'boolean') {
      throw new TypeError('environments.' + name + '.allowReset must be a boolean')
    }
  }
  if (
    settings.client !== undefined &&
    (settings.client === null ||
      Array.isArray(settings.client) ||
      (typeof settings.client !== 'object' &&
        typeof settings.client !== 'function' &&
        typeof settings.client !== 'string'))
  ) {
    throw new TypeError('client must be an object')
  }
  if (settings.createClient !== undefined && typeof settings.createClient !== 'function') {
    throw new TypeError('createClient must be a function')
  }
  if (
    settings.adapter !== undefined &&
    (typeof settings.adapter !== 'object' ||
      settings.adapter === null ||
      Array.isArray(settings.adapter))
  ) {
    throw new TypeError('adapter must be an object')
  }
  if (connectionKeys.filter((key) => settings[key] !== undefined).length > 1) {
    throw new TypeError('Configure one database adapter, client, or client factory')
  }
}

export async function loadProjectConfig(
  overrides: ZenlevConfig = {},
  explicitConfig?: string,
  options: { readonly loadClientModule?: boolean; readonly lintCatalogConnection?: boolean } = {},
): Promise<ResolvedProjectConfig> {
  const initialCwd = resolve(overrides.cwd ?? process.cwd())
  const packagePath = resolve(initialCwd, 'package.json')
  const dedicatedPath = explicitConfig
    ? resolve(initialCwd, explicitConfig)
    : await implicitConfig(initialCwd)
  const fromPackage = await packageLayer(packagePath)
  const dedicated = dedicatedPath ? await dedicatedLayer(dedicatedPath) : {}
  const combined = merge(merge(fromPackage, dedicated), { ...overrides })
  validate(combined)
  validateDynamicConfig(combined.dynamicModels as ZenlevConfig['dynamicModels'])
  if (
    options.loadClientModule !== false &&
    !(options.lintCatalogConnection && (combined.lint as ZenlevConfig['lint'])?.catalog?.connect) &&
    typeof combined.clientModule === 'string'
  ) {
    const owner =
      dedicated.clientModule !== undefined && dedicatedPath ? dedicatedPath : packagePath
    const modulePath = resolve(dirname(owner), combined.clientModule)
    const namespace: { default?: unknown } = await import(pathToFileURL(modulePath).href)
    if (typeof namespace.default !== 'function') {
      throw new TypeError('Client module must default-export a factory: ' + modulePath)
    }
    combined.createClient = namespace.default as ClientFactory<unknown>
    delete combined.clientModule
  }
  const cwd = overrides.cwd ?? (combined.cwd as string | undefined) ?? '.'
  const resolvedCwd = overrides.cwd === undefined ? resolve(initialCwd, cwd) : initialCwd
  const hasLintPlugins = (layer: Layer) =>
    Object.hasOwn(object(layer.lint ?? {}, 'lint'), 'plugins')
  const lintPluginBase = hasLintPlugins({ ...overrides })
    ? resolvedCwd
    : dedicatedPath && hasLintPlugins(dedicated)
      ? dirname(dedicatedPath)
      : initialCwd
  return normalizeConfigPaths(combined as ZenlevConfig, {
    cwd: resolvedCwd,
    lintPluginBase,
    defaultEnv: process.env.NODE_ENV ?? 'development',
  })
}

function normalizeConfigPaths(
  config: ZenlevConfig,
  options: {
    readonly cwd?: string
    readonly lintPluginBase?: string
    readonly defaultEnv?: string
  } = {},
): ResolvedProjectConfig {
  const cwd = resolve(options.cwd ?? config.cwd ?? process.cwd())
  return {
    ...config,
    cwd,
    ...(config.lint === undefined ? {} : { lintPluginBase: options.lintPluginBase ?? cwd }),
    env: config.env ?? options.defaultEnv ?? 'development',
    migrationsDir: resolve(cwd, config.migrationsDir ?? 'migrations'),
    ...(config.schema === undefined ? {} : { schema: resolve(cwd, config.schema) }),
  }
}

/** Normalize an explicit object without reading project files or loading client modules. */
export function normalizeProjectConfig(
  config: ZenlevConfig,
  options: {
    readonly cwd?: string
    readonly lintPluginBase?: string
    readonly defaultEnv?: string
  } = {},
): ResolvedProjectConfig {
  const normalized = merge({}, object(config, 'Zenlev config')) as ZenlevConfig
  validate(normalized as Layer)
  validateDynamicConfig(normalized.dynamicModels)
  return normalizeConfigPaths(normalized, options)
}

export function defineConfig<const Config extends ZenlevConfig>(config: Config): Config {
  return config
}

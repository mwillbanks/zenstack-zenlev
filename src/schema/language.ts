import { missingDependency } from '../optional'

type Language = typeof import('@zenstackhq/language')
type Ast = typeof import('@zenstackhq/language/ast')
type Utils = typeof import('@zenstackhq/language/utils')

export let loadDocument: Language['loadDocument']
export let ZModelCodeGenerator: Language['ZModelCodeGenerator']
export let isArrayExpr: Ast['isArrayExpr']
export let isDataModel: Ast['isDataModel']
export let isDataSource: Ast['isDataSource']
export let isEnum: Ast['isEnum']
export let isPlugin: Ast['isPlugin']
export let isReferenceExpr: Ast['isReferenceExpr']
export let getAllFields: Utils['getAllFields']
export let getAttributeArg: Utils['getAttributeArg']
export let getDataSourceProvider: Utils['getDataSourceProvider']
export let getLiteral: Utils['getLiteral']
export let getPluginDocuments: Utils['getPluginDocuments']
export let getStringLiteral: Utils['getStringLiteral']

/** Await this before using the ZModel bindings. `loadResolvedZModel` does so for its callers. */
export async function loadLanguage(): Promise<void> {
  const missing = missingDependency('@zenstackhq/language', 'Reading a ZModel schema')
  ;({ loadDocument, ZModelCodeGenerator } = await import('@zenstackhq/language').catch(missing))
  ;({ isArrayExpr, isDataModel, isDataSource, isEnum, isPlugin, isReferenceExpr } =
    await import('@zenstackhq/language/ast').catch(missing))
  ;({
    getAllFields,
    getAttributeArg,
    getDataSourceProvider,
    getLiteral,
    getPluginDocuments,
    getStringLiteral,
  } = await import('@zenstackhq/language/utils').catch(missing))
}

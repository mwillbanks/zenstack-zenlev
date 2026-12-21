import { missingDependency } from '../../optional'

type Oxc = typeof import('oxc-parser')

export let parseSync: Oxc['parseSync']
export let visitorKeys: Oxc['visitorKeys']

/** Await this before using the parser bindings. */
export async function loadOxc(): Promise<void> {
  ;({ parseSync, visitorKeys } = await import('oxc-parser').catch(
    missingDependency('oxc-parser', 'TypeScript migration and application lint'),
  ))
}

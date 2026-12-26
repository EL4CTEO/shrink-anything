import type { Kind, Project, Proposal } from '../model.js'
import { analyzeAssets } from './assets.js'
import { analyzeComposer } from './composer.js'
import { analyzeManifests } from './manifests.js'
import { analyzeNpm } from './npm.js'

/** Static evidence only. No package managers, installation or project code. */
export function analyzeInventory(project: Project, only?: readonly Kind[]): Proposal[] {
  return [
    ...(!only || only.includes('dep')
      ? [...analyzeNpm(project), ...analyzeManifests(project), ...analyzeComposer(project)]
      : []),
    ...(!only || only.includes('asset') || only.includes('duplicate') ? analyzeAssets(project) : []),
  ]
}

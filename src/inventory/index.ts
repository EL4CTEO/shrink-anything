import type { Project, Proposal } from '../model.js'
import { analyzeAssets } from './assets.js'
import { analyzeComposer } from './composer.js'
import { analyzeManifests } from './manifests.js'
import { analyzeNpm } from './npm.js'

/** Static evidence only. No package managers, installation or project code. */
export function analyzeInventory(project: Project): Proposal[] {
  return [
    ...analyzeNpm(project),
    ...analyzeManifests(project),
    ...analyzeComposer(project),
    ...analyzeAssets(project),
  ]
}

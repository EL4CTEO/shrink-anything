import type { Node } from 'web-tree-sitter'
import type { Proposal, SourceFile } from '../../model.js'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

export interface Policy {
  declarations?: (root: Node) => Iterable<Declaration>
  allow?: (language: SourceLanguage, decl: Declaration, text: string, path: string) => string | undefined
  dynamic?: (language: SourceLanguage, text: string) => boolean
  imports?: (language: SourceLanguage, file: SourceFile, root: Node) => Proposal[]
}

/** A blocker in a consumer may affect another language in the same runtime. */
export function family(language: SourceLanguage): readonly SourceLanguage[] {
  switch (language) {
    case 'c':
    case 'cpp':
    case 'objc':
      return ['c', 'cpp', 'objc']
    case 'scala':
    case 'kotlin':
    case 'java':
      return ['scala', 'kotlin', 'java']
    case 'lua':
    case 'luau':
      return ['lua', 'luau']
    default:
      return [language]
  }
}

export async function policy(language: SourceLanguage): Promise<Policy> {
  switch (language) {
    case 'css': {
      const { cssDeclarations, cssPolicy, cssDynamic } = await import('./css.js')
      return { declarations: cssDeclarations, allow: cssPolicy, dynamic: cssDynamic }
    }
    case 'r': {
      const { rDeclarations, rPolicy, rDynamic } = await import('./r.js')
      return { declarations: rDeclarations, allow: rPolicy, dynamic: rDynamic }
    }
    case 'powershell': {
      const { powershellDeclarations, psPolicy, psDynamic } = await import('./powershell.js')
      return { declarations: powershellDeclarations, allow: psPolicy, dynamic: psDynamic }
    }
    case 'c':
    case 'cpp':
    case 'objc':
    case 'zig': {
      const { native, nativeDynamic } = await import('./native.js')
      return { allow: native, dynamic: nativeDynamic }
    }
    case 'scala':
    case 'java':
    case 'kotlin':
    case 'csharp': {
      const { jvm, jvmDynamic } = await import('./jvm.js')
      return { allow: jvm, dynamic: jvmDynamic }
    }
    case 'php':
    case 'ruby':
    case 'elixir': {
      const { dynamic, dynamicLookup } = await import('./dynamic.js')
      return { allow: dynamic, dynamic: dynamicLookup }
    }
    case 'lua':
    case 'luau':
    case 'bash': {
      const { script, scriptDynamic } = await import('./script.js')
      return { allow: script, dynamic: scriptDynamic }
    }
    case 'dart':
    case 'swift':
    case 'solidity': {
      const { mobile, mobileDynamic } = await import('./mobile.js')
      return { allow: mobile, dynamic: mobileDynamic }
    }
    case 'python':
    case 'rust':
    case 'go':
      return { imports: (await import('./imports.js')).imports }
  }
}

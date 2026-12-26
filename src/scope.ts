/** One representation for CLI, API, cache keys, baselines, saved plans and MCP. */
export interface ScanProfile {
  /** Check language-specific private declarations and imports. */
  deep?: boolean
  /** Traverse JavaScript and TypeScript imports from known entry points. */
  graph?: boolean
  /** Additional project-relative roots, never a replacement for detected roots. */
  entries?: readonly string[]
  /** Plan synchronized npm manifest and lockfile edits. */
  deps?: boolean
  /** Try lossless PNG and data JSON optimizations. */
  assets?: boolean
  /** Enable all four optional analysis passes. */
  full?: boolean
}

export function profile(input: ScanProfile) {
  return {
    ...(input.deep || input.full ? { deep: true as const } : {}),
    ...(input.graph || input.entries?.length || input.full ? { graph: true as const } : {}),
    ...(input.deps || input.full ? { deps: true as const } : {}),
    ...(input.assets || input.full ? { assets: true as const } : {}),
    ...(input.entries?.length ? { entries: [...new Set(input.entries)].sort() } : {}),
  }
}

export function profileKey(input: ScanProfile) {
  const { entries, ...flags } = profile(input)
  return [...Object.keys(flags), ...(entries ?? []).map((path) => 'entry:' + path)]
}

/** For printable commands. Never interpolate arbitrary project paths into a shell. */
export function profileFlags(input: ScanProfile) {
  const { entries: _, ...flags } = profile(input)
  return flags.deep && flags.graph && flags.deps && flags.assets
    ? '--full'
    : Object.keys(flags)
        .map((name) => '--' + name)
        .join(' ')
}

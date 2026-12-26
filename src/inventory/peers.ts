// Only positive hints are consumed. A lock entry alone never counts as a use.
// Unrecognized shapes leave the enclosing manifest review-only.
export class Peers {
  private readonly byHost = new Map<string, Set<string>>()

  constructor() {
    // Framework integrations commonly installed in standalone example apps,
    // including ones left out of the parent workspace's lockfile.
    this.add('@chakra-ui/react', ['@emotion/react', '@emotion/styled', 'framer-motion'])
    this.add('@mui/material', ['@emotion/react', '@emotion/styled'])
    this.add('@testing-library/react', ['@testing-library/dom'])
  }

  private add(host: string, names: string[]) {
    const peers = this.byHost.get(host) ?? new Set<string>()
    for (const name of names) peers.add(name)
    this.byHost.set(host, peers)
  }

  metadata(name: unknown, peers: unknown) {
    if (typeof name === 'string' && peers && typeof peers === 'object' && !Array.isArray(peers)) {
      this.add(name, Object.keys(peers))
    }
  }

  // Match just the package > peerDependencies > name hierarchy in pnpm YAML,
  // JSON-style pnpm blocks and Yarn's modern .lock format. Ignore nested values.
  readBlocks(text: string) {
    let owner = ''
    let ownerLevel = -1
    let peerLevel = -1
    let entryLevel = -1
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const level = raw.length - raw.trimStart().length
      if (level <= ownerLevel) owner = ''
      if (level <= peerLevel) peerLevel = -1
      const header = /^["']?((?:@[\w.-]+\/)?[\w.-]+)@(?:npm:)?[^"']+["']?:\s*\{?$/.exec(line)
      if (header) {
        owner = header[1]
        ownerLevel = level
        peerLevel = -1
      } else if (owner && /^["']?peerDependencies["']?:\s*\{?$/.test(line)) {
        peerLevel = level
        entryLevel = -1
      } else if (owner && peerLevel >= 0) {
        if (entryLevel < 0) entryLevel = level
        const key = /^["']?((?:@[\w.-]+\/)?[\w.-]+)["']?:/.exec(line)
        if (entryLevel === level && key) this.add(owner, [key[1]])
      }
    }
  }

  get(name: string) {
    return this.byHost.get(name) ?? []
  }
}

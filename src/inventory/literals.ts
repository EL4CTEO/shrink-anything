/** TOML tables and Composer package records share this structural check. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Recognize escaped package specifiers and asset filenames without evaluation. */
export function decodeEscapes(text: string): string {
  return text.replace(
    /\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2})|(\/))/gi,
    (original, scalar, unit, byte, slash) => {
      if (slash) return slash
      const code = parseInt(scalar ?? unit ?? byte, 16)
      return code <= 0x10ffff ? String.fromCodePoint(code) : original
    },
  )
}

import { hash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

// Git's wire format requires full blob IDs, a zlib stream, alphabetic row
// lengths and five base85 characters per four bytes. Include reverse data
// for git apply -R. Only the image optimizer can offer a binary replacement.
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'
const oid = (data: Buffer) =>
  hash('sha1', Buffer.concat([Buffer.from('blob ' + data.length + '\0'), data]), 'hex')

function literal(input: Buffer) {
  const packed = deflateSync(input)
  const rows = ['literal ' + input.length]
  for (let offset = 0; offset < packed.length; offset += 52) {
    const n = Math.min(52, packed.length - offset)
    let line = String.fromCharCode((n <= 26 ? 64 : 70) + n)
    for (let i = offset; i < offset + n; i += 4) {
      let integer =
        packed[i] * 0x1000000 +
        (packed[i + 1] ?? 0) * 0x10000 +
        (packed[i + 2] ?? 0) * 256 +
        (packed[i + 3] ?? 0)
      let digits = ''
      for (let k = 0; k < 5; k++) {
        digits = alphabet[integer % 85] + digits
        integer = Math.floor(integer / 85)
      }
      line += digits
    }
    rows.push(line)
  }
  return rows.join('\n') + '\n\n'
}

export function imagePatch(path: string, before: Buffer, after: Buffer, mode: number) {
  if (
    !/\.png$/i.test(path) ||
    [before, after].some((b) => b.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
  )
    throw new Error('Expected a PNG replacement: ' + path)
  return (
    'diff --git "a/' +
    path +
    '" "b/' +
    path +
    '"\nindex ' +
    oid(before) +
    '..' +
    oid(after) +
    (mode & 0o100 ? ' 100755\n' : ' 100644\n') +
    'GIT binary patch\n' +
    literal(after) +
    literal(before)
  )
}

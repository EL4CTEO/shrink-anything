import stringWidth from 'string-width'
import { fit, size } from './display.js'
import { VERSION, type Analysis } from './engine.js'

// Includes the two paths of docs/assets/mark.svg followed by the remaining
// wordmark glyphs. No runtime asset lookup or installed logo font is needed.
const wordmark =
  '<g transform="matrix(1 0 -0.25 1 18 0)" fill-rule="evenodd" stroke-width="2" stroke-linejoin="round"><path transform="translate(0 0)" fill="#F3F0E7" stroke="#F3F0E7" d="M6 5H44V17H14V38H6L0 32V11Z M38 59H0V47H30V26H38L44 32V53Z"/><path transform="translate(0 0)" fill="#49E7AD" stroke="#49E7AD" d="M18 26H26V38H18Z"/><path transform="translate(52 0)" fill="#F3F0E7" stroke="#F3F0E7" d="M0 5H14V26H30V5H44V59H30V38H14V59H0Z"/><path transform="translate(104 0)" fill="#F3F0E7" stroke="#F3F0E7" d="M0 5H36L42 11V33L35 40L44 59H28L20 41H14V59H0ZM14 17V29H28V17Z"/><path transform="translate(156 0)" fill="#F3F0E7" stroke="#F3F0E7" d="M0 5H14V59H0Z"/><path transform="translate(178 0)" fill="#F3F0E7" stroke="#F3F0E7" d="M0 59V5H14L32 33V5H46V59H32L14 31V59Z"/><path transform="translate(232 0)" fill="#F3F0E7" stroke="#F3F0E7" d="M0 5H14V25H18L28 5H44L30 31L44 59H28L18 38H14V59H0Z"/><path transform="translate(294 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 59V11L6 5H36L42 11V59H28V42H14V59ZM14 17H28V30H14Z"/><path transform="translate(344 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 59V5H14L32 33V5H46V59H32L14 31V59Z"/><path transform="translate(398 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 5H15L22 21L29 5H44L29 36V59H15V36Z"/><path transform="translate(450 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 5H38V17H26V59H12V17H0Z"/><path transform="translate(496 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 5H14V26H30V5H44V59H30V38H14V59H0Z"/><path transform="translate(548 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 5H14V59H0Z"/><path transform="translate(570 0)" fill="#49E7AD" stroke="#49E7AD" d="M0 59V5H14L32 33V5H46V59H32L14 31V59Z"/><path transform="translate(624 0)" fill="#49E7AD" stroke="#49E7AD" d="M6 5H42V17H14V47H28V40H22V28H42V53L36 59H6L0 53V11Z"/></g>'

function projectName(value: string) {
  const name = value
    .slice(0, 512)
    .toWellFormed()
    .replace(/[\u061c\u200e\u200f\ufeff\uFFFE\uFFFF]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  const short = fit(name, 30).trim() || 'Project'
  const font = Math.min(22, Math.floor(485 / stringWidth(short)))
  const text = short
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
  return { text, font }
}

const count = (n: number) => n.toLocaleString('en-US')

/** A static PR summary. Use the independent edit estimates, never sum overlapping findings. */
export function card(a: Analysis): string {
  const { name, files, eligible, review, estimatedBytes } = a.summary
  const project = projectName(name)
  if ([files, eligible, review, estimatedBytes].some((n) => !Number.isSafeInteger(n) || n < 0)) {
    throw new RangeError('Scan counts must be nonnegative integers.')
  }
  const [amount, unit] = size(estimatedBytes).split(' ')
  const indexed = count(files) + (files === 1 ? ' file indexed' : ' files indexed')
  const warnings = a.project.warnings.length
  const notice = count(warnings) + (warnings === 1 ? ' warning' : ' warnings')
  const status = a.cached ? 'Cached scan · Unverified' : 'Static scan · Unverified'
  const total = eligible + review
  const split = total ? ((414 * eligible) / total).toFixed(2) : '0'
  const metric = (x: number, value: number, color: string) => {
    const digits = count(value)
    const font = Math.min(46, Math.floor(260 / digits.length))
    return `<text x="${x}" y="187" font-size="${font}" font-weight="600" fill="${color}">${digits}</text>`
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="920" height="312" viewBox="0 0 920 312" role="img" aria-labelledby="sa-title sa-desc">
<title id="sa-title">Shrink Anything · ${project.text}</title>
<desc id="sa-desc">${status}. ${indexed}. ${count(eligible)} ready to test, up to ${count(estimatedBytes)} byte${estimatedBytes === 1 ? '' : 's'} in estimated savings. ${count(review)} for manual review. ${notice}. Version ${VERSION}.</desc>
<rect x="1" y="1" width="918" height="310" rx="20" fill="#111413" stroke="#323A36" stroke-width="2"/>
<g transform="translate(36 28) scale(.36)">${wordmark}</g>
<defs><clipPath id="project-width"><rect x="380" y="14" width="508" height="54"/></clipPath></defs>
<g fill="#F3F0E7" font-family="Segoe UI, DejaVu Sans, sans-serif">
  <text x="298" y="46" font-size="16" fill="#A4AFA9">v${VERSION}</text>
  <text x="882" y="48" text-anchor="end" font-size="${project.font}" font-weight="600" clip-path="url(#project-width)">${project.text}</text>
  <path d="M38 80H882M38 244H882M418 112V212" fill="none" stroke="#36403B" stroke-width="1.5"/>
  <g font-size="19" font-weight="500" fill="#B9C2BB">
    <text x="38" y="130">Estimated savings</text>
    <text x="468" y="130">Ready to test</text>
    <text x="692" y="130">Manual review</text>
  </g>
  <text x="35" y="205" font-size="${Math.min(72, Math.floor(385 / amount.length))}" font-weight="700" fill="#49E7AD">${amount}<tspan dx="10" font-size="32" font-weight="600">${unit}</tspan></text>
  ${metric(467, eligible, '#49E7AD')}
  ${metric(691, review, '#F3F0E7')}
  <rect x="468" y="205" width="414" height="7" rx="3.5" fill="${total ? '#A1ADA5' : '#36403B'}"/>
  <rect x="468" y="205" width="${split}" height="7" rx="3.5" fill="#49E7AD"/>
  <g font-size="17" fill="#B9C2BB">
    <path d="M39 267h8l4 4h9v13H39zm0 7h21" stroke="#B9C2BB" stroke-width="1.7" fill="none" stroke-linejoin="round"/>
    <text x="72" y="282">${indexed}</text>
    <text x="882" y="282" text-anchor="end">${status}</text>
    ${warnings ? `<text x="460" y="282" text-anchor="middle" fill="#F6C16F" font-weight="600">${notice}</text>` : ''}
  </g>
</g>
</svg>\n`
}

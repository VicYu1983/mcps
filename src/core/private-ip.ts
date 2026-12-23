/** 私有／loopback／link-local 位址檢查，供只連內網的模組共用。 */
import { isIP } from 'node:net'

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  if (family === 4) {
    const octets = host.split('.').map((part) => Number(part))
    const [a, b] = octets
    if (a === undefined || b === undefined) return false
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a === 127 ||
      (a === 169 && b === 254)
    )
  }
  if (family === 6) {
    const lower = host.toLowerCase()
    return (
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    )
  }
  return false
}

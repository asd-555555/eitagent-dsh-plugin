/**
 * Text and value hygiene helpers.
 *
 * Remote payloads are untrusted: everything that reaches a tool result goes
 * through `clipText`, arrays and objects are capped, and any string that might
 * have been echoed from a credential passes through `redactSecrets` first.
 */

const SECRET_PATTERNS = [
  /\beit_session\s*=\s*[^;\s"',]+/gi,
  /\b(?:cookie|set-cookie|authorization|x-api-key)\s*[:=]\s*[^\r\n;]+/gi,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
]

/** Collapse whitespace, strip control characters, and bound the length. */
export function clipText(value, max = 400) {
  const text = String(value ?? '')
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max - 1)) + '…'
}

/** Keep line structure (used for rendered answers) but bound the size. */
export function clipBlock(value, max = 2000) {
  const text = String(value ?? '').replace(/\u0000/g, '')
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max - 1)) + '…'
}

/**
 * Replace anything that looks like a credential.
 *
 * @param {string} value
 * @param {string[]} [secrets] exact values (cookie, token) to scrub
 */
export function redactSecrets(value, secrets = []) {
  let text = String(value ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    text = text.split(secret).join('[redacted]')
  }
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]')
  return text
}

/** True for a plain JSON object (not null, not an array). */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Pick a bounded scalar: booleans and finite numbers pass, strings are clipped. */
export function scalar(value, max = 200) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return clipText(value, max)
  return null
}

/** Take the first `max` items of an array (bounded), or an empty array. */
export function boundedArray(value, max) {
  return Array.isArray(value) ? value.slice(0, max) : []
}

/** Only http(s) URLs survive; anything else yields null. */
export function safeUrl(value) {
  const text = clipText(value, 1200)
  if (!text) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return text
  } catch {
    return null
  }
}

/**
 * Copy only named fields that exist, clipped.
 *
 * @param {Record<string, unknown>} source
 * @param {string[]} fields
 * @param {number} max
 */
export function pickText(source, fields, max = 300) {
  const out = {}
  if (!isRecord(source)) return out
  for (const field of fields) {
    const value = source[field]
    if (typeof value === 'string' && value.trim()) out[field] = clipText(value, max)
  }
  return out
}

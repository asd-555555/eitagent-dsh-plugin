/**
 * Error types used across the plugin.
 *
 * Every error carries a short, redacted `message` that is safe to hand back to
 * the model: no cookie, no credential, no request body. `code` is a stable,
 * machine-readable tag so tests and tool output do not have to parse English
 * or Chinese prose.
 */

/** Configuration is unusable; the plugin must not activate. */
export class ConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
    this.code = 'invalid_config'
  }
}

/** A remote call or its response failed. */
export class EitError extends Error {
  /**
   * @param {string} code stable tag, e.g. 'timeout', 'unauthorized'
   * @param {string} message redacted, bounded, human-readable text
   * @param {{status?: number, cause?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'EitError'
    this.code = code
    if (options.status !== undefined) this.status = options.status
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/**
 * Map any thrown value onto the bounded error payload the tools return.
 *
 * @param {unknown} error
 * @param {string[]} [secrets] values that must never appear in output
 */
export function errorPayload(error, secrets = []) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'internal_error'
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const payload = { code, message: clip(redact(raw, secrets), 300) }
  if (Number.isInteger(error?.status)) payload.status = error.status
  return payload
}

const RESERVED_MESSAGE = /\[redacted\]/g

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(0, max - 1) + '…' : value
}

function redact(text, secrets) {
  let value = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    value = value.split(secret).join('[redacted]')
  }
  return value.replace(RESERVED_MESSAGE, '[redacted]')
}

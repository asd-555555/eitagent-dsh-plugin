import { EitError } from './errors.js'
import { clipText, redactSecrets } from './safety.js'

/** Default cap for a JSON response body (512 KiB). */
export const MAX_JSON_BYTES = 512 * 1024
/** Only this much of an error body is read before it is discarded. */
export const MAX_ERROR_BYTES = 4096

/**
 * Join a normalized base URL (which may carry a path) with a service path.
 *
 * @param {string} baseUrl
 * @param {string} path
 * @param {Record<string, string|number|boolean|undefined|null>} [query]
 * @returns {URL}
 */
export function buildUrl(baseUrl, path, query) {
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/'
  const url = new URL(String(path).replace(/^\/+/, ''), base)
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null) continue
    const text = String(value)
    if (!text) continue
    url.searchParams.set(key, text)
  }
  return url
}

/**
 * An AbortSignal that fires on caller cancellation or on timeout, plus a
 * `timedOut` flag so the two cases produce different error codes.
 *
 * @param {AbortSignal|undefined} signal
 * @param {number} timeoutMs
 */
export function linkAbort(signal, timeoutMs) {
  const controller = new AbortController()
  const state = { signal: controller.signal, timedOut: false, dispose() {} }
  const onAbort = () => {
    try {
      controller.abort(signal?.reason)
    } catch {
      controller.abort()
    }
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  let timer = null
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      state.timedOut = true
      controller.abort(new EitError('timeout', 'timeout'))
    }, timeoutMs)
  }
  state.dispose = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort)
    }
  }
  return state
}

/**
 * Read a response body with a hard byte cap.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
export async function readBounded(response, maxBytes = MAX_JSON_BYTES) {
  const body = response?.body
  if (!body || typeof body.getReader !== 'function') {
    const text = typeof response?.text === 'function' ? await response.text() : ''
    if (byteLength(text) > maxBytes) throw tooLarge(maxBytes)
    return text
  }
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  const parts = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw tooLarge(maxBytes)
      parts.push(decoder.decode(value, { stream: true }))
    }
  } catch (error) {
    try {
      await reader.cancel()
    } catch {
      /* the stream is already gone */
    }
    throw error
  }
  parts.push(decoder.decode())
  return parts.join('')
}

function tooLarge(maxBytes) {
  return new EitError('response_too_large', `EIT Nexus 响应超过 ${maxBytes} 字节上限，已中止读取。`)
}

function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).byteLength
}

/**
 * Build the bounded, redacted error for a non-2xx response.
 *
 * @param {number} status
 * @param {string} body
 * @param {string[]} [secrets]
 */
export function httpStatusError(status, body, secrets = []) {
  const detail = clipText(redactSecrets(extractDetail(body), secrets), 180)
  const base = `EIT Nexus 返回 HTTP ${status}`
  const unavailable = status === 502 || status === 503 || status === 504
  const hint =
    status === 401 || status === 403
      ? '（需要有效的 EIT Nexus 会话凭据）'
      : status === 429
        ? '（请求过于频繁，请稍后再试）'
        : unavailable
          ? '（服务端未就绪或暂时不可用，请稍后重试）'
          : ''
  const code =
    status === 401 || status === 403
      ? 'unauthorized'
      : status === 404
        ? 'not_found'
        : status === 429
          ? 'rate_limited'
          : unavailable
            ? 'service_unavailable'
            : 'http_status'
  return new EitError(code, clipText(detail ? `${base}：${detail}${hint}` : `${base}${hint}`, 320), { status })
}

function extractDetail(body) {
  const text = String(body ?? '').trim()
  if (!text) return ''
  if (text.startsWith('<')) return ''
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === 'string') return parsed
    if (parsed && typeof parsed === 'object') {
      for (const key of ['detail', 'message', 'error', 'title']) {
        const value = parsed[key]
        if (typeof value === 'string' && value.trim()) return value.trim()
        if (Array.isArray(value) && value.length > 0 && typeof value[0]?.msg === 'string') return value[0].msg
      }
    }
  } catch {
    /* not JSON: fall through to the raw text */
  }
  return text
}

/**
 * HTTP client bound to one configuration. Only `fetch` is used, so the plugin
 * has no runtime dependency and tests can inject a stub.
 *
 * Non-GET requests carry `Origin: <baseUrl origin>` and every request carries
 * `X-EIT-Client: workspace`; the Nexus write guard requires both.
 *
 * @param {{settings: import('./config.js').NexusSettings, fetchImpl: typeof fetch}} options
 */
export function createRequester({ settings, fetchImpl }) {
  if (typeof fetchImpl !== 'function') {
    throw new EitError('fetch_unavailable', '当前运行环境没有可用的内置 fetch，无法连接 EIT Nexus。')
  }

  /**
   * @param {string} target
   * @param {object} [options]
   */
  async function open(target, options = {}) {
    const method = String(options.method || 'GET').toUpperCase()
    const headers = { 'x-eit-client': 'workspace', accept: options.accept || 'application/json' }
    for (const [key, value] of Object.entries(options.headers || {})) headers[key.toLowerCase()] = value
    if (method !== 'GET' && method !== 'HEAD') headers.origin = settings.origin
    const init = { method, headers, redirect: 'error' }
    if (options.json !== undefined) {
      init.body = JSON.stringify(options.json)
      headers['content-type'] = options.contentType || 'application/json'
    }
    const url = buildUrl(settings.baseUrl, target, options.query)
    const link = linkAbort(options.signal, options.timeoutMs ?? settings.timeoutMs)
    init.signal = link.signal
    let response
    try {
      response = await fetchImpl(url, init)
    } catch (error) {
      link.dispose()
      throw translateFetchError(error, { link, signal: options.signal, timeoutMs: options.timeoutMs ?? settings.timeoutMs, secrets: options.secrets })
    }
    return { response, link, url }
  }

  /** Read JSON and retain response headers for the explicit login flow. */
  async function jsonRaw(target, options = {}) {
    const { response, link } = await open(target, options)
    const secrets = options.secrets || []
    const timeoutMs = options.timeoutMs ?? settings.timeoutMs
    const readOrTranslate = async (maxBytes) => {
      try {
        return await readBounded(response, maxBytes)
      } catch (error) {
        if (error instanceof EitError) throw error
        throw translateFetchError(error, { link, signal: options.signal, timeoutMs, secrets })
      }
    }
    try {
      if (!response.ok) {
        const body = await readOrTranslate(MAX_ERROR_BYTES).catch(() => '')
        throw httpStatusError(response.status, body, secrets)
      }
      const text = await readOrTranslate(options.maxBytes ?? MAX_JSON_BYTES)
      const trimmed = text.trim()
      if (!trimmed) return { value: null, response }
      try {
        return { value: JSON.parse(trimmed), response }
      } catch {
        throw new EitError('invalid_response', 'EIT Nexus 返回的内容不是合法 JSON。')
      }
    } finally {
      link.dispose()
    }
  }

  return {
    /** @returns {Promise<unknown>} */
    async json(target, options = {}) {
      return (await jsonRaw(target, options)).value
    },

    jsonRaw,

    /**
     * Open an event-stream response. The caller owns `dispose`.
     *
     * @param {string} target
     * @param {object} [options]
     */
    async stream(target, options = {}) {
      const { response, link } = await open(target, options)
      const secrets = options.secrets || []
      if (!response.ok) {
        try {
          const body = await readBounded(response, MAX_ERROR_BYTES).catch(() => '')
          throw httpStatusError(response.status, body, secrets)
        } finally {
          link.dispose()
        }
      }
      if (!response.body || typeof response.body.getReader !== 'function') {
        link.dispose()
        throw new EitError('invalid_response', 'EIT Nexus 未返回可读取的事件流。')
      }
      return { body: response.body, dispose: link.dispose }
    },
  }
}

function translateFetchError(error, { link, signal, timeoutMs, secrets }) {
  if (link.timedOut) {
    return new EitError('timeout', `EIT Nexus 请求超时（${timeoutMs} 毫秒）。`, { cause: error })
  }
  if (signal?.aborted) {
    return new EitError('aborted', '请求已取消。', { cause: error })
  }
  const causeCode = typeof error?.cause?.code === 'string' && /^[A-Za-z0-9_:-]{1,40}$/.test(error.cause.code)
    ? ` [${error.cause.code}]`
    : ''
  const detail = clipText(redactSecrets(error instanceof Error ? error.message : String(error), secrets), 180)
  return new EitError('network', clipText(`无法连接 EIT Nexus：${detail || '网络错误'}${causeCode}`, 300), { cause: error })
}

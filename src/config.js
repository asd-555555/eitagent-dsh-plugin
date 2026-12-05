import { ConfigError } from './errors.js'

/**
 * @typedef {object} NexusSettings
 * @property {string} baseUrl normalized origin plus path, no trailing slash
 * @property {string} origin scheme + host + port, used for the Origin header
 * @property {number} timeoutMs
 * @property {number} chatTimeoutMs
 * @property {boolean} enableChat
 * @property {string} sessionCookieEnv
 */

export const DEFAULTS = Object.freeze({
  baseUrl: 'https://nexus.ratemyeit.uk',
  timeoutMs: 30000,
  chatTimeoutMs: 180000,
  enableChat: false,
  sessionCookieEnv: 'EIT_NEXUS_SESSION_COOKIE',
})

/** Keys a profile row may set; anything else is rejected, including secrets. */
export const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULTS))

const MAX_TIMEOUT_MS = 600000
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i

/**
 * Validate and normalize a plugin config row.
 *
 * There is no schema library here on purpose: the plugin has zero runtime npm
 * dependencies, and an explicit error message per field is more useful than a
 * generic schema complaint. Unknown keys are rejected rather than ignored so a
 * credential accidentally placed in config fails activation instead of being
 * silently forwarded to the service.
 *
 * @param {unknown} input
 * @returns {NexusSettings}
 */
export function normalizeConfig(input) {
  if (input === undefined || input === null) input = {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ConfigError('插件配置必须是一个对象。')
  }

  const unknown = Object.keys(input).filter((key) => !CONFIG_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new ConfigError(
      `配置项无法识别：${unknown.join('、')}。允许的配置项为 ${CONFIG_KEYS.join('、')}；` +
        '会话凭据只能通过凭据记录或环境变量提供，不能写进配置。',
    )
  }

  const baseUrl = normalizeBaseUrl(input.baseUrl === undefined ? DEFAULTS.baseUrl : input.baseUrl)
  const timeoutMs = positiveInt('timeoutMs', input.timeoutMs, DEFAULTS.timeoutMs)
  const chatTimeoutMs = positiveInt('chatTimeoutMs', input.chatTimeoutMs, DEFAULTS.chatTimeoutMs)
  const enableChat = booleanValue('enableChat', input.enableChat, DEFAULTS.enableChat)
  const sessionCookieEnv = envName(input.sessionCookieEnv === undefined ? DEFAULTS.sessionCookieEnv : input.sessionCookieEnv)

  return Object.freeze({
    baseUrl,
    origin: new URL(baseUrl).origin,
    timeoutMs,
    chatTimeoutMs,
    enableChat,
    sessionCookieEnv,
  })
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError('baseUrl 必须是非空字符串。')
  }
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new ConfigError('baseUrl 不是合法的 URL。')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError('baseUrl 只允许 https:，或回环地址使用 http:。')
  }
  if (url.username || url.password) {
    throw new ConfigError('baseUrl 不能包含用户名或密码。')
  }
  if (url.search) throw new ConfigError('baseUrl 不能带查询串。')
  if (url.hash) throw new ConfigError('baseUrl 不能带片段。')
  if (!url.hostname) throw new ConfigError('baseUrl 缺少主机名。')
  if (url.protocol === 'http:' && !LOOPBACK.test(url.hostname)) {
    throw new ConfigError('非回环地址的 baseUrl 必须使用 https:。')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.protocol}//${url.host}${path}`
}

function positiveInt(name, value, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${name} 必须是正整数（毫秒）。`)
  }
  if (value > MAX_TIMEOUT_MS) {
    throw new ConfigError(`${name} 不能超过 ${MAX_TIMEOUT_MS} 毫秒。`)
  }
  return value
}

function booleanValue(name, value, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(`${name} 必须是布尔值。`)
  return value
}

function envName(value) {
  if (typeof value !== 'string' || !ENV_NAME.test(value.trim())) {
    throw new ConfigError('sessionCookieEnv 必须是合法的环境变量名（字母或下划线开头，仅含字母、数字、下划线）。')
  }
  return value.trim()
}

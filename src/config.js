import z from '@deepseek-ai/schemastery'
import { ConfigError } from './errors.js'

/**
 * @typedef {object} NexusSettings
 * @property {string} baseUrl normalized origin plus path, no trailing slash
 * @property {string} origin scheme + host + port, used for the Origin header
 * @property {string} campusApiUrl normalized local EIT Campus Agent address
 * @property {boolean} campusAutoStart start the local Campus Agent on demand
 * @property {number} timeoutMs
 * @property {number} chatTimeoutMs
 * @property {boolean} enableChat
 * @property {string} sessionCookieEnv
 */

export const DEFAULTS = Object.freeze({
  baseUrl: 'https://nexus.ratemyeit.uk',
  campusApiUrl: 'http://127.0.0.1:8790',
  campusAutoStart: true,
  timeoutMs: 30000,
  chatTimeoutMs: 180000,
  enableChat: false,
  sessionCookieEnv: 'EIT_NEXUS_SESSION_COOKIE',
})

/** Editable Host row schema used by the Plugins configuration page. */
export const Config = z.object({
  baseUrl: z.string().default(DEFAULTS.baseUrl).volatile(),
  campusApiUrl: z.string().default(DEFAULTS.campusApiUrl).volatile(),
  campusAutoStart: z.boolean().default(DEFAULTS.campusAutoStart).volatile(),
  timeoutMs: z.number().default(DEFAULTS.timeoutMs).volatile(),
  chatTimeoutMs: z.number().default(DEFAULTS.chatTimeoutMs).volatile(),
  enableChat: z.boolean().default(DEFAULTS.enableChat).volatile(),
  sessionCookieEnv: z.string().default(DEFAULTS.sessionCookieEnv).volatile(),
})

/** Keys a profile row may set; anything else is rejected, including secrets. */
export const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULTS))

const MAX_TIMEOUT_MS = 600000
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i

/**
 * Validate and normalize a plugin config row.
 *
 * Validation stays explicit at the business boundary in addition to the Host
 * schema: an invalid URL or timeout gets a specific Chinese diagnostic. Unknown
 * keys are rejected rather than ignored so a credential accidentally placed in
 * config fails activation instead of being silently forwarded to the service.
 *
 * @param {unknown} input
 * @returns {NexusSettings}
 */
export function normalizeConfig(input) {
  input = readVolatile(input)
  if (input === undefined || input === null) input = {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ConfigError('插件配置必须是一个对象。')
  }
  const source = { ...input }
  for (const key of CONFIG_KEYS) {
    if (Object.hasOwn(source, key)) source[key] = readVolatile(source[key])
  }

  const unknown = Object.keys(source).filter((key) => !CONFIG_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new ConfigError(
      `配置项无法识别：${unknown.join('、')}。允许的配置项为 ${CONFIG_KEYS.join('、')}；` +
        '会话凭据只能通过凭据记录或环境变量提供，不能写进配置。',
    )
  }

  const baseUrl = normalizeUrl('baseUrl', source.baseUrl === undefined ? DEFAULTS.baseUrl : source.baseUrl)
  const campusApiUrl = normalizeUrl(
    'campusApiUrl',
    source.campusApiUrl === undefined ? DEFAULTS.campusApiUrl : source.campusApiUrl,
  )
  const campusAutoStart = booleanValue('campusAutoStart', source.campusAutoStart, DEFAULTS.campusAutoStart)
  const timeoutMs = positiveInt('timeoutMs', source.timeoutMs, DEFAULTS.timeoutMs)
  const chatTimeoutMs = positiveInt('chatTimeoutMs', source.chatTimeoutMs, DEFAULTS.chatTimeoutMs)
  const enableChat = booleanValue('enableChat', source.enableChat, DEFAULTS.enableChat)
  const sessionCookieEnv = envName(source.sessionCookieEnv === undefined ? DEFAULTS.sessionCookieEnv : source.sessionCookieEnv)

  return Object.freeze({
    baseUrl,
    origin: new URL(baseUrl).origin,
    campusApiUrl,
    campusAutoStart,
    timeoutMs,
    chatTimeoutMs,
    enableChat,
    sessionCookieEnv,
  })
}

function readVolatile(value) {
  return typeof value === 'object' && value !== null && typeof value.get === 'function'
    ? value.get()
    : value
}

/** Live view over DSH volatile values; ordinary configs remain static values. */
export function createLiveSettings(config) {
  normalizeConfig(config)
  const settings = {}
  for (const key of [...CONFIG_KEYS, 'origin']) {
    Object.defineProperty(settings, key, {
      enumerable: true,
      get: () => normalizeConfig(config)[key],
    })
  }
  return Object.freeze(settings)
}

function normalizeUrl(name, value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError(`${name} 必须是非空字符串。`)
  }
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new ConfigError(`${name} 不是合法的 URL。`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError(`${name} 只允许 https:，或回环地址使用 http:。`)
  }
  if (url.username || url.password) {
    throw new ConfigError(`${name} 不能包含用户名或密码。`)
  }
  if (url.search) throw new ConfigError(`${name} 不能带查询串。`)
  if (url.hash) throw new ConfigError(`${name} 不能带片段。`)
  if (!url.hostname) throw new ConfigError(`${name} 缺少主机名。`)
  if (url.protocol === 'http:' && !LOOPBACK.test(url.hostname)) {
    throw new ConfigError(`非回环地址的 ${name} 必须使用 https:。`)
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

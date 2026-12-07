import { EitError, errorPayload } from './errors.js'
import { isRecord, redactSecrets } from './safety.js'

const SEALED_JSON = 'application/vnd.eit.sealed+json'
const MAX_RECORD = 16384
const MAX_ENVELOPE = 4096
const MAX_CHALLENGE = 512
const MAX_PUBLIC_KEY = 8192
const utf8 = new TextEncoder()

/** Normalize a copied cookie without ever returning it to the model or UI. */
export function normalizeSessionCookie(raw) {
  let value = String(raw ?? '').trim()
  if (!value) return ''
  if (/^cookie\s*:/i.test(value)) value = value.replace(/^cookie\s*:/i, '').trim()
  if (/^eit_session\s*=/i.test(value)) value = value.replace(/^[^=]*=/, '')
  const semicolon = value.indexOf(';')
  if (semicolon !== -1) value = value.slice(0, semicolon)
  value = value.trim().replace(/^["']+|["']+$/g, '').trim()
  if (!value) return ''
  if (/[\s\r\n\u0000-\u001f]/.test(value)) return ''
  if (!/^[\x21-\x7e]+$/.test(value)) return ''
  return value
}

function parseCredentialRecord(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { raw: '', cookie: '', campusEnvelope: '' }
  if (!text.startsWith('{')) return { raw: text, cookie: normalizeSessionCookie(text), campusEnvelope: '' }
  if (text.length > MAX_RECORD) throw new EitError('invalid_credential', '凭据记录过长，请重新登录 EIT Nexus。')
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new EitError('invalid_credential', '凭据记录格式无效，请重新登录 EIT Nexus。')
  }
  if (!isRecord(value) || value.v !== 1 || typeof value.cookie !== 'string') {
    throw new EitError('invalid_credential', '凭据记录版本无效，请重新登录 EIT Nexus。')
  }
  const campusEnvelope = typeof value.campusEnvelope === 'string' ? value.campusEnvelope.trim() : ''
  if (campusEnvelope.length > MAX_ENVELOPE || /[\r\n\u0000]/.test(campusEnvelope)) {
    throw new EitError('invalid_credential', '校园授权凭据格式无效，请重新登录 EIT Nexus。')
  }
  return { raw: text, cookie: normalizeSessionCookie(value.cookie), campusEnvelope }
}

/**
 * Resolve one record containing `{v,cookie,campusEnvelope}`. A legacy raw cookie
 * remains valid for public chat and local Nexus installations. The encrypted
 * campus envelope is reusable only with the session that issued it.
 */
export async function resolveNexusCredentials({ credentials, env, name }) {
  let raw = ''
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(name)
      if (typeof hit === 'string') raw = hit
      else if (isRecord(hit) && typeof hit.value === 'string') raw = hit.value
      else if (isRecord(hit) && typeof hit.secret === 'string') raw = hit.secret
    } catch (error) {
      const fromEnv = env?.[name]
      if (typeof fromEnv !== 'string' || !fromEnv.trim()) {
        throw new EitError('credential_unavailable', '无法读取 DSH 凭据记录，请检查凭据服务状态或重新登录。', { cause: error })
      }
      raw = fromEnv
    }
  }
  if (!raw) {
    const fromEnv = env?.[name]
    if (typeof fromEnv === 'string') raw = fromEnv
  }
  const parsed = parseCredentialRecord(raw)
  if (parsed.raw && !parsed.cookie) {
    throw new EitError('invalid_credential', 'Cookie 格式无效：请重新登录，或只复制 eit_session 的原始 Value。')
  }
  return { cookie: parsed.cookie, campusEnvelope: parsed.campusEnvelope }
}

/** Backwards-compatible helper used by the read-only connection probe. */
export async function resolveSessionCookie(options) {
  return (await resolveNexusCredentials(options)).cookie
}

function base64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function decodeBase64(value, label, max) {
  if (typeof value !== 'string' || !value || value.length > max || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new EitError('invalid_response', `EIT Nexus 返回的${label}格式无效。`)
  }
  return Uint8Array.from(Buffer.from(value, 'base64'))
}

function aad(purpose, method, path, challenge) {
  return utf8.encode(['EIT1', purpose, method, path, challenge].join('\n'))
}

function cryptoApi() {
  if (!globalThis.crypto?.subtle || typeof globalThis.crypto?.getRandomValues !== 'function') {
    throw new EitError('crypto_unavailable', '当前 DSH 运行环境不支持 Nexus 加密登录。')
  }
  return globalThis.crypto
}

/** One sealed-input packet, exactly matching upstream public/secure-input.js. */
async function seal(client, path, method, data, purpose, options) {
  const crypto = cryptoApi()
  const handshake = await client.secureInputChallenge({ path, method, purpose }, options)
  const challenge = typeof handshake?.challenge === 'string' ? handshake.challenge : ''
  if (!challenge || challenge.length > MAX_CHALLENGE || /[\r\n\u0000]/.test(challenge)) {
    throw new EitError('invalid_response', 'EIT Nexus 返回的加密挑战无效。')
  }
  const publicBytes = decodeBase64(handshake?.public_key, '加密公钥', MAX_PUBLIC_KEY)
  let recipient
  try {
    recipient = await crypto.subtle.importKey('spki', publicBytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
  } catch (error) {
    throw new EitError('invalid_response', 'EIT Nexus 返回的加密公钥无法使用。', { cause: error })
  }
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
  try {
    const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, recipient, raw)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad(purpose, method, path, challenge) },
      key,
      utf8.encode(JSON.stringify(data)),
    )
    return {
      key,
      challenge,
      packet: { challenge, key: base64(wrapped), iv: base64(iv), cipher: base64(cipher) },
    }
  } finally {
    raw.fill(0)
  }
}

/** Create the one-use, path-bound authorization for a campus business POST. */
export async function createCampusAuthorization(client, path, options) {
  const envelope = typeof options?.campusEnvelope === 'string' ? options.campusEnvelope.trim() : ''
  if (!envelope) return ''
  const { packet } = await seal(client, path, 'POST', { envelope }, 'grant', options)
  return 'EITCampus1 ' + base64(utf8.encode(JSON.stringify(packet)))
}

/** Add a fresh authorization only when the current session has a campus grant. */
export async function withCampusAuthorization(client, path, options) {
  const authorization = await createCampusAuthorization(client, path, options)
  if (!authorization) return options
  return { ...options, headers: { ...(options.headers || {}), authorization } }
}

function loginCookie(response) {
  const headers = response?.headers
  const values = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers?.get?.('set-cookie') || '']
  for (const value of values) {
    const match = /(?:^|,\s*)eit_session=([^;]+)/i.exec(String(value))
    if (match) return normalizeSessionCookie(`eit_session=${match[1]}`)
  }
  return ''
}

async function decryptCampusGrant(value, sealed) {
  if (value === undefined || value === null) return ''
  if (!isRecord(value)) throw new EitError('invalid_response', 'EIT Nexus 返回的校园授权格式无效。')
  const iv = decodeBase64(value.iv, '校园授权 IV', 64)
  const cipher = decodeBase64(value.cipher, '校园授权密文', MAX_RECORD)
  try {
    const plain = await cryptoApi().subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad('reply', 'POST', '/api/auth/login', sealed.challenge) },
      sealed.key,
      cipher,
    )
    const grant = JSON.parse(new TextDecoder().decode(plain))
    if (!isRecord(grant) || typeof grant.envelope !== 'string' || !grant.envelope || grant.envelope.length > MAX_ENVELOPE) {
      throw new Error('invalid grant')
    }
    return grant.envelope
  } catch (error) {
    throw new EitError('invalid_response', '无法解密 EIT Nexus 返回的校园授权。', { cause: error })
  }
}

function credentialJson(cookie, campusEnvelope) {
  return JSON.stringify({ v: 1, cookie, campusEnvelope })
}

/**
 * Explicit user-initiated Nexus login. The password exists only in this call's
 * sealed request; only the session cookie and encrypted grant are persisted.
 */
export async function loginEitNexus(context, input, signal) {
  const student = typeof input?.student === 'string' ? input.student.trim() : ''
  const password = typeof input?.password === 'string' ? input.password : ''
  const secrets = [student, password]
  try {
    if (!student || student.length > 128 || /[\r\n\u0000]/.test(student)) {
      throw new EitError('invalid_arguments', '请输入有效的 Nexus 学号。')
    }
    if (!password.trim() || utf8.encode(password).length > 2048) {
      throw new EitError('invalid_arguments', '请输入有效密码（UTF-8 不超过 2048 字节）。')
    }
    if (signal?.aborted) throw new EitError('aborted', '登录已取消。')
    const { client, credentials, settings } = context
    if (!credentials || typeof credentials.set !== 'function') {
      throw new EitError('credential_unavailable', '当前 DSH 环境不能保存登录凭据。')
    }
    const options = { signal, secrets, timeoutMs: settings.timeoutMs }
    const sealed = await seal(
      client,
      '/api/auth/login',
      'POST',
      { student, password, campus_login: true },
      'input',
      options,
    )
    const { value, response } = await client.login(sealed.packet, {
      ...options,
      contentType: SEALED_JSON,
    })
    const cookie = loginCookie(response)
    if (!cookie) throw new EitError('invalid_response', '登录成功但响应缺少 eit_session，请重新登录。')
    const campusEnvelope = await decryptCampusGrant(value?.campus_session, sealed)
    const record = credentialJson(cookie, campusEnvelope)
    await credentials.set(settings.sessionCookieEnv, record)
    return {
      ok: true,
      status: 'connected',
      campus: Boolean(campusEnvelope),
      checkedAt: new Date().toISOString(),
      message: campusEnvelope
        ? '登录成功，已生成会话和校园自动填充凭据；密码未保存。'
        : '登录成功，已生成会话凭据；当前响应未包含校园自动填充授权。',
    }
  } catch (error) {
    const payload = errorPayload(error, secrets)
    return { ok: false, error: { code: payload.code, message: redactSecrets(payload.message, secrets) } }
  }
}

/** Owner-only DSH route used by the Plugins form; no secret is returned. */
export function registerEitNexusLoginRoute(ctx, context) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  if (!connection || typeof connection.fetch?.register !== 'function') return undefined
  return connection.fetch.register({
    path: '/api/eitagent-nexus/login',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let result
      try {
        const text = await request.text()
        if (text.length > MAX_RECORD) throw new EitError('invalid_arguments', '登录请求过大。')
        const input = JSON.parse(text)
        result = await loginEitNexus(context, input, request.signal)
      } catch (error) {
        result = { ok: false, error: errorPayload(error) }
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
      })
    },
  })
}

import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS, normalizeConfig } from '../src/config.js'

test('defaults match the documented patch row', () => {
  const settings = normalizeConfig({})
  assert.equal(settings.baseUrl, 'https://nexus.ratemyeit.uk')
  assert.equal(settings.origin, 'https://nexus.ratemyeit.uk')
  assert.equal(settings.timeoutMs, 30000)
  assert.equal(settings.chatTimeoutMs, 180000)
  assert.equal(settings.enableChat, false)
  assert.equal(settings.sessionCookieEnv, 'EIT_NEXUS_SESSION_COOKIE')
  assert.deepEqual(DEFAULTS, {
    baseUrl: 'https://nexus.ratemyeit.uk',
    timeoutMs: 30000,
    chatTimeoutMs: 180000,
    enableChat: false,
    sessionCookieEnv: 'EIT_NEXUS_SESSION_COOKIE',
  })
  assert.ok(Object.isFrozen(settings))
})

test('undefined and null configs fall back to defaults', () => {
  assert.equal(normalizeConfig(undefined).baseUrl, DEFAULTS.baseUrl)
  assert.equal(normalizeConfig(null).timeoutMs, DEFAULTS.timeoutMs)
})

test('https base URLs keep a port and a service path, without a trailing slash', () => {
  assert.equal(normalizeConfig({ baseUrl: 'https://example.org:8443/' }).baseUrl, 'https://example.org:8443')
  assert.equal(normalizeConfig({ baseUrl: 'https://example.org/nexus/' }).baseUrl, 'https://example.org/nexus')
  assert.equal(normalizeConfig({ baseUrl: 'https://example.org/nexus' }).baseUrl, 'https://example.org/nexus')
  assert.equal(normalizeConfig({ baseUrl: '  https://example.org  ' }).baseUrl, 'https://example.org')
})

test('http is accepted only for loopback hosts', () => {
  for (const host of ['localhost', '127.0.0.1', '127.8.9.10', '[::1]']) {
    const settings = normalizeConfig({ baseUrl: `http://${host}:8000` })
    assert.equal(settings.baseUrl, `http://${host}:8000`, host)
    assert.equal(settings.origin, `http://${host}:8000`, host)
  }
  assert.throws(() => normalizeConfig({ baseUrl: 'http://nexus.ratemyeit.uk' }), /回环|https/)
  assert.throws(() => normalizeConfig({ baseUrl: 'http://201.1.1.1' }), /回环|https/)
})

test('base URLs with credentials, query strings, fragments, or other schemes are rejected', () => {
  assert.throws(() => normalizeConfig({ baseUrl: 'https://user:pass@nexus.test' }), /用户名或密码/)
  assert.throws(() => normalizeConfig({ baseUrl: 'https://nexus.test/?token=abc' }), /查询串/)
  assert.throws(() => normalizeConfig({ baseUrl: 'https://nexus.test/#x' }), /片段/)
  assert.throws(() => normalizeConfig({ baseUrl: 'ftp://nexus.test' }), /https/)
  assert.throws(() => normalizeConfig({ baseUrl: 'not a url' }), /合法/)
  assert.throws(() => normalizeConfig({ baseUrl: 42 }), /非空字符串/)
  assert.throws(() => normalizeConfig({ baseUrl: '   ' }), /非空字符串/)
})

test('timeouts must be positive safe integers', () => {
  for (const bad of [0, -1, 1.5, '30000', Number.NaN, Number.POSITIVE_INFINITY, 600001]) {
    assert.throws(() => normalizeConfig({ timeoutMs: bad }), /正整数|不能超过/, String(bad))
  }
  assert.equal(normalizeConfig({ timeoutMs: 1 }).timeoutMs, 1)
  assert.equal(normalizeConfig({ chatTimeoutMs: 600000 }).chatTimeoutMs, 600000)
})

test('enableChat is strictly boolean', () => {
  assert.throws(() => normalizeConfig({ enableChat: 'yes' }), /布尔值/)
  assert.throws(() => normalizeConfig({ enableChat: 1 }), /布尔值/)
  assert.equal(normalizeConfig({ enableChat: true }).enableChat, true)
})

test('sessionCookieEnv must be a valid environment variable name', () => {
  assert.equal(normalizeConfig({ sessionCookieEnv: 'MY_EIT_COOKIE' }).sessionCookieEnv, 'MY_EIT_COOKIE')
  assert.equal(normalizeConfig({ sessionCookieEnv: '_x1' }).sessionCookieEnv, '_x1')
  for (const bad of ['EIT-NEXUS', '1ABC', 'A B', '', 'A;B', 5]) {
    assert.throws(() => normalizeConfig({ sessionCookieEnv: bad }), /环境变量名/, String(bad))
  }
})

test('unknown keys are rejected, so a pasted secret fails activation', () => {
  const message = (() => {
    try {
      normalizeConfig({ sessionCookie: 'eit_session=secret-value' })
    } catch (error) {
      return error.message
    }
    return ''
  })()
  assert.match(message, /无法识别/)
  assert.match(message, /凭据/)
  assert.doesNotMatch(message, /eit_session=secret-value/)
  assert.throws(() => normalizeConfig({ apiKey: 'x' }), /无法识别/)
})

test('non-object configs are rejected', () => {
  assert.throws(() => normalizeConfig('https://nexus.test'), /对象/)
  assert.throws(() => normalizeConfig([]), /对象/)
})

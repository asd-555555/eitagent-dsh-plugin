import test from 'node:test'
import assert from 'node:assert/strict'

import { checkEitNexusConnection, registerEitNexusCheckRoute } from '../src/remote.js'
import { settingsFor } from './support.js'

const COOKIE = 'remote-test-cookie-value'

function contextFor({ bootstrap, cookie = COOKIE } = {}) {
  const calls = []
  return {
    calls,
    value: {
      settings: settingsFor(),
      env: {},
      credentials: { resolve: async () => cookie ? { value: cookie } : undefined },
      client: {
        bootstrap: async (options) => {
          calls.push(options)
          if (bootstrap instanceof Error) throw bootstrap
          return bootstrap?.()
        },
      },
    },
  }
}

test('the credential probe reports a connected session without exposing account data or the cookie', async () => {
  const { value, calls } = contextFor({ bootstrap: () => ({ user: { private: true }, flags: {} }) })
  const result = await checkEitNexusConnection(value)
  assert.equal(result.status, 'connected')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.cookie, `eit_session=${COOKIE}`)
  assert.deepEqual(calls[0].secrets, [COOKIE])
  assert.doesNotMatch(JSON.stringify(result), new RegExp(COOKIE))
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test('the probe reports campus authorization from a generated credential without exposing it', async () => {
  const campusEnvelope = 'fake-remote-campus-envelope'
  const { value, calls } = contextFor({ bootstrap: () => ({ user: { id: 'private' } }) })
  value.credentials = {
    resolve: async () => ({ value: JSON.stringify({ v: 1, cookie: COOKIE, campusEnvelope }) }),
  }
  const result = await checkEitNexusConnection(value)
  assert.equal(result.status, 'connected')
  assert.equal(result.campus, true)
  assert.match(result.message, /校园自动填充授权可用/)
  assert.deepEqual(calls[0].secrets, [COOKIE, campusEnvelope])
  assert.doesNotMatch(JSON.stringify(result), /fake-remote-campus-envelope|remote-test-cookie-value|private/)
})

test('the credential probe distinguishes missing, expired, and unavailable', async () => {
  const missing = contextFor({ cookie: '', bootstrap: () => ({ user: null }) })
  assert.equal((await checkEitNexusConnection(missing.value)).status, 'missing')
  assert.equal(missing.calls.length, 0)

  const expired = contextFor({ bootstrap: () => ({ user: null }) })
  assert.equal((await checkEitNexusConnection(expired.value)).status, 'expired')

  const unauthorized = new Error('unauthorized')
  unauthorized.code = 'unauthorized'
  assert.equal((await checkEitNexusConnection(contextFor({ bootstrap: unauthorized }).value)).status, 'expired')

  const network = new Error(`private host failed with ${COOKIE}`)
  network.code = 'network'
  const unavailable = await checkEitNexusConnection(contextFor({ bootstrap: network }).value)
  assert.equal(unavailable.status, 'unavailable')
  assert.doesNotMatch(JSON.stringify(unavailable), new RegExp(COOKIE))
  assert.doesNotMatch(unavailable.message, /private host/)
})

test('the probe reports invalid copied cookie text without attempting a request', async () => {
  const { value, calls } = contextFor({ cookie: '中文-cookie', bootstrap: () => ({ user: null }) })
  const result = await checkEitNexusConnection(value)
  assert.equal(result.status, 'invalid')
  assert.match(result.message, /原始 Value/)
  assert.equal(calls.length, 0)
})

test('the exact DSH route serves bounded JSON on Web and Electron without exposing credentials', async () => {
  const { value } = contextFor({ bootstrap: () => ({ user: { id: 'not-serialized' } }) })
  let route
  let disposed = false
  const ctx = {
    get(name) {
      if (name !== 'connection') return undefined
      return {
        fetch: {
          register(definition) {
            route = definition
            return async () => { disposed = true }
          },
        },
      }
    },
  }
  const dispose = registerEitNexusCheckRoute(ctx, value)
  assert.equal(route.path, '/api/eitagent-nexus/check')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')
  const response = await route.fetch(new Request('http://localhost/api/eitagent-nexus/check'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const result = await response.json()
  assert.equal(result.status, 'connected')
  assert.doesNotMatch(JSON.stringify(result), /not-serialized|remote-test-cookie-value/)
  await dispose()
  assert.equal(disposed, true)
})

test('a profile without Connection keeps public tools available', () => {
  assert.equal(registerEitNexusCheckRoute({ get: () => undefined }, {}), undefined)
})

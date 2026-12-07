/**
 * Unit tests for src/campus-auth.js.
 *
 * No real network and no real credentials. The RSA-OAEP key pair is generated
 * per run with Node's built-in WebCrypto; every fixture value is an obvious
 * fake built at runtime. The tests mock `client.secureInputChallenge` /
 * `client.login` (plus one end-to-end pass through the real client with a
 * mocked fetch) and play the simulated Nexus server: decrypt the sealed
 * request with the private key and the documented AAD, verify the plaintext
 * body, then seal the reply grant with the recovered AES key.
 *
 * Storage contract under test: a single DSH credential record replaced via
 * `credentials.set(name, jsonString)` where the string is
 * `{"v":1,"cookie":...,"campusEnvelope":...}`; legacy hand-pasted raw cookies
 * stay readable through resolveNexusCredentials.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createCampusAuthorization,
  loginEitNexus,
  normalizeSessionCookie,
  registerEitNexusLoginRoute,
  resolveNexusCredentials,
  resolveSessionCookie,
  withCampusAuthorization,
} from '../src/campus-auth.js'
import { createNexusClient } from '../src/client.js'
import { jsonResponse, mockFetch, settingsFor } from './support.js'

/* ---------------- obvious-fake fixtures (built, never copy-pasted secrets) ---------------- */

const STU = ['FAKE', 'STUDENT', '0001'].join('-')
const PWD = ['FAKE', 'PASSW0RD', 'NOT-REAL', '999'].join('-')
const CK = ['FAKE', 'EITSESSION', 'NOTREAL', 'abcdef'].join('-')
const CK2 = ['FAKE', 'EITSESSION', 'SECOND', 'abcdef'].join('-')
const GRANT = ['ENCv1', 'FAKE-GRANT', 'NOTREAL'].join('.')
const CHAL = ['FAKE', 'CHALLENGE', 'NOTREAL', '01'].join('-')
const SEALED_JSON = 'application/vnd.eit.sealed+json'
const cookieHeader = (value) => `eit_session=${value}; Path=/; HttpOnly; SameSite=Lax`

const utf8 = new TextEncoder()
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const unb64 = (text) => Uint8Array.from(Buffer.from(text, 'base64'))
const buildAad = (purpose, method, path, challenge) =>
  utf8.encode(['EIT1', purpose, method, path, challenge].join('\n'))

/* ---------------- simulated server (WebCrypto) ---------------- */

/** One ephemeral 2048-bit RSA-OAEP(SHA-256) pair shared by the whole file. */
let serverPromise
function serverKeys() {
  serverPromise ??= (async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['encrypt', 'decrypt'],
    )
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey)
    return { privateKey: pair.privateKey, publicKeyB64: b64(new Uint8Array(spki)) }
  })()
  return serverPromise
}

/** Server side: unwrap the AES key, then AES-GCM-open the packet with the AAD. */
async function openPacket(privateKey, packet, purpose, method, path) {
  const rawKey = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, unb64(packet.key))
  const aesKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(packet.iv), additionalData: buildAad(purpose, method, path, packet.challenge) },
    aesKey,
    unb64(packet.cipher),
  )
  return { body: JSON.parse(new TextDecoder().decode(plain)), aesKey }
}

/** Server side: seal a reply (e.g. campus_session) with the request's AES key. */
async function sealReply(aesKey, challenge, object, purpose = 'reply', method = 'POST', path = '/api/auth/login') {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: buildAad(purpose, method, path, challenge) },
    aesKey,
    utf8.encode(JSON.stringify(object)),
  )
  return { iv: b64(new Uint8Array(iv)), cipher: b64(new Uint8Array(cipher)) }
}

/* ---------------- client / store / context fakes ---------------- */

/**
 * Mock client exposing exactly what campus-auth calls. `behavior` selects the
 * scenario; the happy login records the server-decrypted body.
 */
function fakeClient(behavior = {}) {
  const calls = { handshakes: [], logins: [], loginBody: null }
  let challengeHits = 0
  return Object.assign(calls, {
    async secureInputChallenge(payload, options) {
      calls.handshakes.push({ payload, options })
      challengeHits += 1
      if (behavior.challengeError) throw behavior.challengeError
      if (behavior.challengeFor) return behavior.challengeFor(challengeHits)
      return { challenge: CHAL, public_key: (await serverKeys()).publicKeyB64 }
    },
    async login(packet, options) {
      calls.logins.push({ packet, options })
      if (behavior.loginError) throw behavior.loginError
      const { privateKey } = await serverKeys()
      const opened = await openPacket(privateKey, packet, 'input', 'POST', '/api/auth/login')
      calls.loginBody = opened.body
      let reply
      if (behavior.replyObject !== undefined) {
        reply = await sealReply(opened.aesKey, packet.challenge, behavior.replyObject)
      } else if (behavior.campusSession !== undefined) {
        reply = behavior.campusSession
      } else {
        reply = await sealReply(opened.aesKey, packet.challenge, { envelope: GRANT })
      }
      const value = behavior.value !== undefined
        ? behavior.value
        : reply ? { user: 'fake-user', campus_session: reply } : { user: 'fake-user' }
      const response = behavior.response ?? new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': cookieHeader(behavior.cookie ?? CK) },
      })
      return { value, response }
    },
  })
}

/** Credential store spy in the current DSH shape: set(name, jsonString). */
function fakeStore() {
  const writes = []
  return {
    writes,
    parsed(index = writes.length - 1) {
      const entry = writes[index]
      return entry ? JSON.parse(entry.value) : null
    },
    async set(name, value) {
      writes.push({ name, value })
    },
  }
}

function contextFor(client, overrides = {}) {
  const settings = overrides.settings ?? settingsFor()
  return {
    client,
    credentials: overrides.credentials === null ? undefined : (overrides.credentials ?? fakeStore()),
    settings,
  }
}

/** Assert none of the live fake secret values appear anywhere in a payload. */
function assertNoSecrets(payload, label) {
  const text = JSON.stringify(payload)
  for (const secret of [STU, PWD, CK, CK2, GRANT]) {
    assert.equal(text.includes(secret), false, `${label} must not leak a fixture secret`)
  }
}

/* ================= 1. sealed login request ================= */

test('loginEitNexus 的登录包可被模拟服务端解密，body 恰为学号/密码/campus_login', async () => {
  const client = fakeClient()
  const store = fakeStore()
  const result = await loginEitNexus(contextFor(client, { credentials: store }), {
    student: ` ${STU} `,
    password: PWD,
  })

  assert.equal(result.ok, true)

  // The handshake names the exact target of the sealed input.
  assert.equal(client.handshakes.length, 1)
  assert.deepEqual(client.handshakes[0].payload, { path: '/api/auth/login', method: 'POST', purpose: 'input' })

  // Server-side decrypt with AAD('input', POST, /api/auth/login, challenge).
  const packet = client.logins[0].packet
  assert.deepEqual(Object.keys(packet).sort(), ['challenge', 'cipher', 'iv', 'key'])
  assert.equal(packet.challenge, CHAL)
  const { privateKey } = await serverKeys()
  const opened = await openPacket(privateKey, packet, 'input', 'POST', '/api/auth/login')
  assert.deepEqual(opened.body, { student: STU, password: PWD, campus_login: true })

  // AAD binding: wrong purpose, method or path cannot open the same packet.
  await assert.rejects(openPacket(privateKey, packet, 'grant', 'POST', '/api/auth/login'))
  await assert.rejects(openPacket(privateKey, packet, 'input', 'GET', '/api/auth/login'))
  await assert.rejects(openPacket(privateKey, packet, 'input', 'POST', '/api/other'))

  // login() was told to use the sealed content type and got the caller options.
  const options = client.logins[0].options
  assert.equal(options.contentType, SEALED_JSON)
  assert.equal(options.timeoutMs, settingsFor().timeoutMs)
  assert.deepEqual(options.secrets, [STU, PWD])
})

test('真实 client + mock fetch 全链路：challenge/login 两次请求，Content-Type 正确', async () => {
  const { privateKey, publicKeyB64 } = await serverKeys()
  const challengeRequests = []
  const loginRequests = []
  const { fetchImpl, calls } = mockFetch(async (call) => {
    if (call.url.pathname === '/api/secure-input/challenge') {
      challengeRequests.push(JSON.parse(call.init.body))
      return jsonResponse({ challenge: CHAL, public_key: publicKeyB64 })
    }
    if (call.url.pathname === '/api/auth/login') {
      const packet = JSON.parse(call.init.body)
      loginRequests.push({ headers: call.init.headers, packet })
      const opened = await openPacket(privateKey, packet, 'input', 'POST', '/api/auth/login')
      const campus_session = await sealReply(opened.aesKey, packet.challenge, { envelope: GRANT })
      return new Response(JSON.stringify({ status: 'ok', campus_session }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': cookieHeader(CK) },
      })
    }
    throw new Error(`unexpected request ${call.url.pathname}`)
  })

  const settings = settingsFor()
  const store = fakeStore()
  const result = await loginEitNexus(
    { client: createNexusClient({ settings, fetchImpl }), credentials: store, settings },
    { student: STU, password: PWD },
  )

  assert.equal(result.ok, true)
  assert.equal(result.campus, true)
  assert.equal(calls.length, 2, 'exactly the handshake plus the login, no business call')
  assert.deepEqual(challengeRequests[0], { path: '/api/auth/login', method: 'POST', purpose: 'input' })
  assert.equal(loginRequests[0].headers['content-type'], SEALED_JSON)
  const { body } = await openPacket(privateKey, loginRequests[0].packet, 'input', 'POST', '/api/auth/login')
  assert.deepEqual(body, { student: STU, password: PWD, campus_login: true })
})

/* ================= 2. persisted record and safe result ================= */

test('credentials.set 收到 (name, {v,cookie,campusEnvelope} JSON 字符串)，返回值不泄露秘密', async () => {
  const client = fakeClient()
  const store = fakeStore()
  const settings = settingsFor()
  const result = await loginEitNexus(contextFor(client, { credentials: store, settings }), {
    student: STU,
    password: PWD,
  })

  assert.equal(store.writes.length, 1)
  const entry = store.writes[0]
  assert.equal(entry.name, settings.sessionCookieEnv)
  assert.equal(typeof entry.value, 'string', 'the record is one JSON string, not an object')
  assert.deepEqual(JSON.parse(entry.value), { v: 1, cookie: CK, campusEnvelope: GRANT })
  assert.equal(entry.value.includes(PWD), false, 'the record holds no password')

  assert.deepEqual(Object.keys(result).sort(), ['campus', 'checkedAt', 'message', 'ok', 'status'])
  assert.equal(result.ok, true)
  assert.equal(result.status, 'connected')
  assert.equal(result.campus, true)
  assert.match(result.message, /密码未保存/)
  assertNoSecrets(result, 'loginEitNexus result')
})

test('再次登录以单条 JSON 凭据原子替换旧记录（set 全量覆盖，不合并字段）', async () => {
  const settings = settingsFor()
  const store = fakeStore()

  const first = await loginEitNexus(contextFor(fakeClient(), { credentials: store, settings }), { student: STU, password: PWD })
  assert.equal(first.ok, true)
  assert.deepEqual(store.parsed(0), { v: 1, cookie: CK, campusEnvelope: GRANT })

  // A second login (fresh session, and the service omits the campus grant this time).
  const second = await loginEitNexus(
    contextFor(fakeClient({ cookie: CK2, campusSession: null }), { credentials: store, settings }),
    { student: STU, password: PWD },
  )
  assert.equal(second.ok, true)
  assert.equal(second.campus, false)

  assert.equal(store.writes.length, 2, 'one atomic set call per login')
  const replaced = store.parsed(1)
  assert.deepEqual(replaced, { v: 1, cookie: CK2, campusEnvelope: '' })
  assert.deepEqual(Object.keys(JSON.parse(store.writes[1].value)), ['v', 'cookie', 'campusEnvelope'], 'full record, not a field patch')
  assert.equal(store.writes[1].value.includes(CK), false, 'the stale session value is gone')
  assert.equal(store.writes[1].value.includes(GRANT), false, 'the stale grant is gone')
})

test('多枚 set-cookie 中也能取出 eit_session；缺 cookie 时不落盘', async () => {
  const withMany = fakeClient({
    response: {
      headers: {
        getSetCookie: () => ['theme=dark; Path=/', cookieHeader(CK), 'csrf=ignored'],
      },
    },
  })
  const store = fakeStore()
  const ok = await loginEitNexus(contextFor(withMany, { credentials: store }), { student: STU, password: PWD })
  assert.equal(ok.ok, true)
  assert.equal(store.parsed().cookie, CK)

  const noCookie = fakeClient({ response: new Response('{}', { status: 200, headers: {} }) })
  const store2 = fakeStore()
  const failed = await loginEitNexus(contextFor(noCookie, { credentials: store2 }), { student: STU, password: PWD })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'invalid_response')
  assert.match(failed.error.message, /缺少 eit_session/)
  assert.equal(store2.writes.length, 0, 'a login without a session value writes nothing')
})

test('无 campus_session 时记录保持空 envelope 且 campus=false', async () => {
  const client = fakeClient({ campusSession: null })
  const store = fakeStore()
  const result = await loginEitNexus(contextFor(client, { credentials: store }), { student: STU, password: PWD })
  assert.equal(result.ok, true)
  assert.equal(result.campus, false)
  assert.match(result.message, /未包含校园自动填充授权/)
  assert.deepEqual(store.parsed(), { v: 1, cookie: CK, campusEnvelope: '' })
})

/* ================= 3. credential resolution (JSON record + manual cookie) ================= */

test('normalizeSessionCookie 清洗复制文本并拒绝非法字符', () => {
  assert.equal(normalizeSessionCookie(`  Cookie: eit_session=${CK}; Path=/; HttpOnly  `), CK)
  assert.equal(normalizeSessionCookie(`"${CK}"`), CK)
  assert.equal(normalizeSessionCookie(`eit_session=${CK};`), CK)
  assert.equal(normalizeSessionCookie(' plain-value '), 'plain-value')
  assert.equal(normalizeSessionCookie('bad value'), '')
  assert.equal(normalizeSessionCookie('bad\nvalue'), '')
  assert.equal(normalizeSessionCookie('中文-cookie'), '')
  assert.equal(normalizeSessionCookie(''), '')
  assert.equal(normalizeSessionCookie(undefined), '')
})

test('resolveNexusCredentials 兼容手动粘贴的旧 raw Cookie 与新 JSON 记录', async () => {
  const name = 'EIT_TEST_VALUE'
  const via = (hit) => ({ credentials: { resolve: async () => hit }, env: {}, name })

  // Legacy manual-copy shapes: prefixed, with attributes, {value}/{secret} wrappers.
  assert.deepEqual(await resolveNexusCredentials(via(cookieHeader(CK))), { cookie: CK, campusEnvelope: '' })
  assert.deepEqual(await resolveNexusCredentials({ credentials: { resolve: async () => ({ secret: `Cookie: ${CK}` }) }, env: {}, name }), { cookie: CK, campusEnvelope: '' })

  // New JSON record, delivered as a string or wrapped in {value}.
  const record = JSON.stringify({ v: 1, cookie: `eit_session=${CK}`, campusEnvelope: GRANT })
  assert.deepEqual(await resolveNexusCredentials(via(record)), { cookie: CK, campusEnvelope: GRANT })
  assert.deepEqual(await resolveNexusCredentials(via({ value: record })), { cookie: CK, campusEnvelope: GRANT })
  assert.equal(await resolveSessionCookie(via(record)), CK, 'probe helper still returns the cookie only')
})

test('resolveNexusCredentials 只在凭据服务不可用或未命中时回退环境变量', async () => {
  const name = 'EIT_TEST_VALUE'
  const envRecord = JSON.stringify({ v: 1, cookie: 'ENV-FALLBACK-NOTREAL', campusEnvelope: '' })

  // Service throws -> env fallback.
  const down = { credentials: { resolve: async () => { throw new Error('store down') } }, env: { [name]: envRecord }, name }
  assert.deepEqual(await resolveNexusCredentials(down), { cookie: 'ENV-FALLBACK-NOTREAL', campusEnvelope: '' })

  // Store miss -> env fallback.
  const miss = { credentials: { resolve: async () => undefined }, env: { [name]: 'ENV-MISS-NOTREAL' }, name }
  assert.deepEqual(await resolveNexusCredentials(miss), { cookie: 'ENV-MISS-NOTREAL', campusEnvelope: '' })

  // No credentials service at all -> env is the only source.
  const noService = { credentials: undefined, env: { [name]: 'PLAIN-ENV-NOTREAL' }, name }
  assert.deepEqual(await resolveNexusCredentials(noService), { cookie: 'PLAIN-ENV-NOTREAL', campusEnvelope: '' })

  // Store hit wins: env is a fallback, never an override.
  const both = { credentials: { resolve: async () => 'STORE-WINS-NOTREAL' }, env: { [name]: 'ENV-IGNORED-NOTREAL' }, name }
  assert.deepEqual(await resolveNexusCredentials(both), { cookie: 'STORE-WINS-NOTREAL', campusEnvelope: '' })

  // Service throws and no usable env -> credential_unavailable (never a silent empty login).
  await assert.rejects(
    resolveNexusCredentials({ credentials: { resolve: async () => { throw new Error('store down') } }, env: { [name]: '   ' }, name }),
    (error) => error.code === 'credential_unavailable',
  )
})

test('resolveNexusCredentials 拒绝损坏记录且不回显内容', async () => {
  const name = 'EIT_TEST_VALUE'
  const via = (raw) => ({ credentials: { resolve: async () => raw }, env: {}, name })
  const cases = [
    ['{"v":2,"cookie":"x"}', /版本无效/],
    ['{"cookie":"x"}', /版本无效/],
    ['{broken json', /格式无效/],
    [`{${'x'.repeat(16384)}`, /过长/],
    [JSON.stringify({ v: 1, cookie: 'C', campusEnvelope: 'embedded\nnewline' }), /校园授权凭据格式无效/],
    [JSON.stringify({ v: 1, cookie: 'C', campusEnvelope: 'E'.repeat(4097) }), /校园授权凭据格式无效/],
    ['eit_session=bad cookie with spaces', /Cookie 格式无效/],
    ['中文-cookie-value', /Cookie 格式无效/],
  ]
  for (const [raw, pattern] of cases) {
    await assert.rejects(
      resolveNexusCredentials(via(raw)),
      (error) => error.code === 'invalid_credential' && pattern.test(error.message) && !error.message.includes(raw.slice(0, 12)),
      `record ${JSON.stringify(raw.slice(0, 24))}…`,
    )
  }
})

/* ================= 4. campus authorization ================= */

test('createCampusAuthorization 生成 EITCampus1 grant 包，服务端解密验证 path/AAD 绑定', async () => {
  const client = fakeClient()
  const path = '/api/actions/fake-action-1/confirm'
  const auth = await createCampusAuthorization(client, path, { campusEnvelope: GRANT, secrets: [] })

  assert.ok(auth.startsWith('EITCampus1 '))
  assert.equal(client.handshakes.length, 1)
  assert.deepEqual(client.handshakes[0].payload, { path, method: 'POST', purpose: 'grant' })

  const json = Buffer.from(auth.slice('EITCampus1 '.length), 'base64').toString('utf8')
  const packet = JSON.parse(json)
  assert.deepEqual(Object.keys(packet).sort(), ['challenge', 'cipher', 'iv', 'key'])
  assert.equal(packet.challenge, CHAL)
  assert.equal(json.includes(GRANT), false, 'the envelope stays encrypted on the wire')

  const { privateKey } = await serverKeys()
  // Correct purpose=grant + this path opens it, and carries only the envelope.
  const opened = await openPacket(privateKey, packet, 'grant', 'POST', path)
  assert.deepEqual(opened.body, { envelope: GRANT })
  // Path/purpose binding: the same packet is unusable for any other target.
  await assert.rejects(openPacket(privateKey, packet, 'grant', 'POST', '/api/actions/other/confirm'))
  await assert.rejects(openPacket(privateKey, packet, 'input', 'POST', path))
  await assert.rejects(openPacket(privateKey, packet, 'grant', 'POST', '/api/auth/login'))
})

test('withCampusAuthorization 仅在有 envelope 时追加 header 且不改原 options', async () => {
  const client = fakeClient()
  const path = '/api/chats/fake-chat/send'

  // No envelope: the very same options object comes back, no handshake.
  const untouched = { signal: undefined, secrets: [] }
  assert.equal(await withCampusAuthorization(client, path, untouched), untouched)
  assert.equal(await createCampusAuthorization(client, path, {}), '')
  assert.equal(await createCampusAuthorization(client, path, undefined), '')
  assert.equal(await createCampusAuthorization(client, path, { campusEnvelope: '' }), '')
  assert.equal(client.handshakes.length, 0, 'a grant is never requested without an envelope')
  // Blank-but-present text is also absent and must not create a challenge.
  assert.equal(await createCampusAuthorization(client, path, { campusEnvelope: '   ' }), '')
  assert.equal(client.handshakes.length, 0)

  const options = { headers: { 'x-eit-client': 'workspace' }, timeoutMs: 1234, campusEnvelope: GRANT }
  const sealed = await withCampusAuthorization(client, path, options)
  assert.notEqual(sealed, options)
  assert.equal(options.headers.authorization, undefined, 'input options were not mutated')
  assert.equal(sealed.timeoutMs, 1234)
  assert.equal(sealed.campusEnvelope, GRANT, 'the envelope travels onward for the record, not the header')
  assert.equal(sealed.headers['x-eit-client'], 'workspace')
  assert.ok(sealed.headers.authorization.startsWith('EITCampus1 '))
  const { privateKey } = await serverKeys()
  const grantPacket = JSON.parse(Buffer.from(sealed.headers.authorization.slice('EITCampus1 '.length), 'base64').toString('utf8'))
  const opened = await openPacket(privateKey, grantPacket, 'grant', 'POST', path)
  assert.deepEqual(opened.body, { envelope: GRANT })
})

/* ================= 5. failure paths: no calls, redacted errors ================= */

test('无效输入在不触达任何调用时就失败', async () => {
  const invalidInputs = [
    [{}, /学号/],
    [{ student: '', password: PWD }, /学号/],
    [{ student: '  ', password: PWD }, /学号/],
    [{ student: STU, password: '' }, /密码/],
    [{ student: STU, password: '   ' }, /密码/],
    [{ student: STU, password: 'x'.repeat(2049) }, /UTF-8 不超过 2048/],
    [{ student: 'S'.repeat(129), password: PWD }, /学号/],
    [{ student: `${STU}\ninject`, password: PWD }, /学号/],
    [undefined, /学号/],
  ]
  for (const [input, pattern] of invalidInputs) {
    const client = fakeClient()
    const result = await loginEitNexus(contextFor(client), input)
    assert.equal(result.ok, false, `input ${JSON.stringify(input)?.slice(0, 30)}`)
    assert.equal(result.error.code, 'invalid_arguments')
    assert.match(result.error.message, pattern)
    assert.equal(client.handshakes.length, 0)
    assert.equal(client.logins.length, 0)
  }
})

test('缺凭据服务（含旧 modifyRecord 形态）或已取消时不发起任何登录调用', async () => {
  for (const credentials of [null, {}, { modifyRecord: async () => {} }, { resolve: async () => CK }]) {
    const client = fakeClient()
    const result = await loginEitNexus(contextFor(client, { credentials }), { student: STU, password: PWD })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'credential_unavailable')
    assert.equal(client.handshakes.length, 0, 'no business call without a writable store')
  }

  const controller = new AbortController()
  controller.abort()
  const client = fakeClient()
  const cancelled = await loginEitNexus(contextFor(client), { student: STU, password: PWD }, controller.signal)
  assert.equal(cancelled.error.code, 'aborted')
  assert.equal(client.handshakes.length, 0, 'an aborted login never reaches the service')
})

test('握手响应无效时止步，不发送 login', async () => {
  const { publicKeyB64 } = await serverKeys()
  const junkKey = b64(utf8.encode('this-is-not-an-spki-key'))
  const badHandshakes = [
    [{ challenge: '', public_key: publicKeyB64 }, /加密挑战无效/],
    [{ challenge: 'c'.repeat(513), public_key: publicKeyB64 }, /加密挑战无效/],
    [{ challenge: 'bad\nchallenge', public_key: publicKeyB64 }, /加密挑战无效/],
    [{}, /加密挑战无效/],
    [{ challenge: 'c'.repeat(513) }, /加密挑战无效/],
    [{ challenge: CHAL, public_key: 'not base64!!' }, /加密公钥格式无效/],
    [{ challenge: CHAL, public_key: junkKey }, /加密公钥无法使用/],
    [{ challenge: CHAL }, /加密公钥格式无效/],
  ]
  for (const [handshake, pattern] of badHandshakes) {
    const client = fakeClient({ challengeFor: () => handshake })
    const result = await loginEitNexus(contextFor(client), { student: STU, password: PWD })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'invalid_response')
    assert.match(result.error.message, pattern)
    assert.equal(client.logins.length, 0, `login must not run for ${pattern}`)
  }
})

test('登录失败与坏响应错误脱敏，不落盘、不泄露秘密', async () => {
  // Business failure: the thrown message embeds both live fake secrets.
  const client = fakeClient({ loginError: new Error(`rejected ${STU} with ${PWD} at /api/auth/login`) })
  const store = fakeStore()
  const failed = await loginEitNexus(contextFor(client, { credentials: store }), { student: STU, password: PWD })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'internal_error')
  assert.match(failed.error.message, /\[redacted\]/)
  assertNoSecrets(failed, 'loginEitNexus error result')
  assert.equal(store.writes.length, 0)

  // Tampered grant ciphertext -> decrypt fails -> nothing is written.
  const tampered = fakeClient({ campusSession: { iv: b64(crypto.getRandomValues(new Uint8Array(12))), cipher: 'QUJDREVG' } })
  const store2 = fakeStore()
  const badCipher = await loginEitNexus(contextFor(tampered, { credentials: store2 }), { student: STU, password: PWD })
  assert.equal(badCipher.error.code, 'invalid_response')
  assert.match(badCipher.error.message, /无法解密/)
  assert.equal(store2.writes.length, 0)

  // Grant sealed with the right key but without an envelope field.
  const noEnvelope = fakeClient({ replyObject: { nope: true } })
  const store3 = fakeStore()
  const badGrant = await loginEitNexus(contextFor(noEnvelope, { credentials: store3 }), { student: STU, password: PWD })
  assert.match(badGrant.error.message, /无法解密/)
  assert.equal(store3.writes.length, 0)

  // Structurally invalid campus_session shapes.
  for (const [campusSession, pattern] of [
    ['opaque-string', /校园授权格式无效/],
    [12345, /校园授权格式无效/],
    [{ iv: '!!not base64!!', cipher: 'QUJD' }, /校园授权 IV\s*格式无效/],
    [{ iv: b64(crypto.getRandomValues(new Uint8Array(12))), cipher: 'z!!x' }, /校园授权密文格式无效/],
  ]) {
    const c = fakeClient({ campusSession })
    const s = fakeStore()
    const r = await loginEitNexus(contextFor(c, { credentials: s }), { student: STU, password: PWD })
    assert.equal(r.error.code, 'invalid_response')
    assert.match(r.error.message, pattern)
    assert.equal(s.writes.length, 0)
  }
})

/* ================= 6. owner route registration ================= */

function routeFixture() {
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
  return { ctx, route: () => route, disposed: () => disposed }
}

function postRequest(body) {
  return new Request('http://dsh.local/api/eitagent-nexus/login', { method: 'POST', body })
}

test('registerEitNexusLoginRoute 注册 POST buffered 路由，响应不泄露秘密', async () => {
  const f = routeFixture()
  const client = fakeClient()
  const store = fakeStore()
  const dispose = registerEitNexusLoginRoute(f.ctx, contextFor(client, { credentials: store }))

  const route = f.route()
  assert.equal(route.path, '/api/eitagent-nexus/login')
  assert.deepEqual(route.methods, ['POST'])
  assert.equal(route.requestBody, 'buffered')

  const response = await route.fetch(postRequest(JSON.stringify({ student: STU, password: PWD })))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.campus, true)
  assertNoSecrets(body, 'route response')
  assert.equal(store.writes.length, 1, 'the record was stored by the flow, never echoed to the caller')

  await dispose()
  assert.equal(f.disposed(), true)

  // Missing connection service -> nothing registered.
  assert.equal(registerEitNexusLoginRoute({ get: () => undefined }, {}), undefined)
  assert.equal(registerEitNexusLoginRoute({}, {}), undefined)
})

test('路由对超大/非法 body 兜底，且缺凭据服务时不发业务请求', async () => {
  const f = routeFixture()
  const client = fakeClient()
  registerEitNexusLoginRoute(f.ctx, contextFor(client, { credentials: fakeStore() }))
  const route = f.route()

  const tooBig = await route.fetch(postRequest('A'.repeat(16385)))
  const bigBody = await tooBig.json()
  assert.equal(bigBody.ok, false)
  assert.equal(bigBody.error.code, 'invalid_arguments')
  assert.match(bigBody.error.message, /登录请求过大/)
  assert.equal(tooBig.headers.get('cache-control'), 'private, no-store')

  const malformed = await route.fetch(postRequest('not-json{{'))
  const badBody = await malformed.json()
  assert.equal(badBody.ok, false)
  assert.equal(badBody.error.code, 'internal_error')
  assertNoSecrets(badBody, 'route parse-failure body')

  assert.equal(client.handshakes.length, 0, 'neither rejected body touched the Nexus service')

  // Route wired without a writable store: business error, still no calls, 200 JSON.
  const f2 = routeFixture()
  const client2 = fakeClient()
  registerEitNexusLoginRoute(f2.ctx, contextFor(client2, { credentials: null }))
  const response = await f2.route().fetch(postRequest(JSON.stringify({ student: STU, password: PWD })))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.error.code, 'credential_unavailable')
  assertNoSecrets(body, 'route credential-missing body')
  assert.equal(client2.handshakes.length, 0)
})

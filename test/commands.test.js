import test from 'node:test'
import assert from 'node:assert/strict'

import { createBookingService, registerBookingCommand } from '../src/commands/booking.js'
import { BOOKING_COMMAND_NAME, decodeBookingEnvelope } from '../src/booking-contract.js'
import { EitError } from '../src/errors.js'
import { settingsFor } from './support.js'

const COOKIE = 'test-cookie-value-123456'
const CHAT = 'chat-1'
const ACT = 'act-1'
const CANCEL = 'cancel-1'

/** Configurable stub client implementing the documented Nexus action contract. */
function makeClient(handlers = {}) {
  const calls = []
  const wrap = (name, fn) => async (...args) => {
    calls.push({ name, args })
    if (!fn) throw new Error(`unexpected client call: ${name}`)
    return fn(...args)
  }
  return {
    calls,
    getChat: wrap('getChat', handlers.getChat),
    confirmAction: wrap('confirmAction', handlers.confirmAction),
    cancelAction: wrap('cancelAction', handlers.cancelAction),
    previewCancellation: wrap('previewCancellation', handlers.previewCancellation),
    checkReceipt: wrap('checkReceipt', handlers.checkReceipt),
    secureInputChallenge: wrap('secureInputChallenge', handlers.secureInputChallenge),
    count(name) { return calls.filter((c) => c.name === name).length },
  }
}

function contextFor(client, { settings, credentials, env } = {}) {
  return {
    settings: settings || settingsFor({ enableChat: true }),
    client,
    credentials: credentials === undefined ? { resolve: async () => COOKIE } : credentials,
    env: env || {},
  }
}

function bookingCard(overrides = {}) {
  return {
    id: ACT,
    kind: 'booking',
    status: 'pending',
    summary: '体育场馆预约',
    result: '',
    expires: Math.floor(Date.now() / 1000) + 600,
    turn_id: 7,
    ...overrides,
  }
}

function cancelCard(overrides = {}) {
  return { id: CANCEL, kind: 'booking_cancel', status: 'pending', summary: '取消预约', result: '', expires: Math.floor(Date.now() / 1000) + 600, ...overrides }
}

function chatWith(...actions) {
  return { id: CHAT, title: '预约', messages: [], actions }
}

/** Run a command line and parse the JSON envelope (works even for syntax errors). */
async function run(service, line, exec) {
  const res = await service.run(line, exec)
  assert.ok(res.kind === 'success' || res.kind === 'error', `bad kind ${res.kind}`)
  assert.equal(typeof res.text, 'string')
  return { res, env: JSON.parse(res.text) }
}

function assertOpts(opt, settings, signal) {
  assert.equal(opt.headers.cookie, `eit_session=${COOKIE}`)
  assert.deepEqual(opt.secrets, [COOKIE])
  assert.equal(opt.timeoutMs, settings.timeoutMs)
  assert.equal(opt.signal, signal)
}

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

test('syntax errors return an error envelope and make zero client calls', async () => {
  const client = makeClient()
  const service = createBookingService(contextFor(client))
  const bad = [
    '', '   ', 'bogus chat-1 act-1', 'confirm', 'confirm chat-1',
    'confirm chat-1 act-1 extra', 'pick chat-1 act-1', 'pick chat-1 act-1 ORDER!',
    'refresh', 'refresh chat-1 auto extra', 'confirm bad/chat act-1',
    'confirm chat-1 bad/action', 'withdraw chat-1', 'check chat-1',
  ]
  for (const line of bad) {
    const { res, env } = await run(service, line)
    assert.equal(res.kind, 'error', line)
    assert.equal(env.sent, 'no', line)
    assert.equal(env.error.code, 'invalid_arguments', line)
    assert.equal(typeof env.userText, 'string')
  }
  assert.equal(client.calls.length, 0)
})

test('refresh auto parses to silent, manual does not', async () => {
  const client = makeClient({ getChat: async () => chatWith(bookingCard()) })
  const service = createBookingService(contextFor(client))
  const auto = await run(service, `refresh ${CHAT} auto`)
  assert.equal(auto.env.silent, true)
  const manual = await run(service, `refresh ${CHAT}`)
  assert.equal(manual.env.silent, undefined)
})

// ---------------------------------------------------------------------------
// keep: zero network, zero credential resolution
// ---------------------------------------------------------------------------

test('keep makes no client call and never resolves credentials', async () => {
  const client = makeClient()
  let resolved = 0
  const credentials = { resolve: async () => { resolved += 1; return COOKIE } }
  const service = createBookingService(contextFor(client, { credentials }))
  const { res, env } = await run(service, `keep ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.op, 'keep')
  assert.equal(env.sent, 'no')
  assert.equal(env.chatId, CHAT)
  assert.equal(env.actionId, ACT)
  assert.equal(client.calls.length, 0)
  assert.equal(resolved, 0)
})

// ---------------------------------------------------------------------------
// Request options contract
// ---------------------------------------------------------------------------

test('every request carries cookie header, signal, secrets and timeoutMs', async () => {
  const settings = settingsFor({ enableChat: true, timeoutMs: 12345 })
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client, { settings }))
  const controller = new AbortController()
  await run(service, `confirm ${CHAT} ${ACT}`, { signal: controller.signal })
  assert.ok(client.calls.length >= 2)
  for (const call of client.calls) {
    assertOpts(call.args[call.args.length - 1], settings, controller.signal)
  }
})

test('a missing credential fails with sent no and zero client calls', async () => {
  const client = makeClient()
  const service = createBookingService(contextFor(client, { credentials: null, env: {} }))
  const { res, env } = await run(service, `confirm ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'error')
  assert.equal(env.sent, 'no')
  assert.equal(env.error.code, 'missing_credential')
  assert.equal(client.calls.length, 0)
})

// ---------------------------------------------------------------------------
// confirm / decline preflight gates: no POST
// ---------------------------------------------------------------------------

test('confirm preflight rejects non-pending / wrong kind / missing / expired without POST', async () => {
  const cases = [
    { card: null, code: 'action_not_found' },
    { card: bookingCard({ kind: 'print_job' }), code: 'not_booking' },
    { card: bookingCard({ status: 'done' }), code: 'not_pending' },
    { card: bookingCard({ status: 'running' }), code: 'not_pending' },
    { card: bookingCard({ status: 'unknown' }), code: 'not_pending' },
    { card: bookingCard({ expires: Math.floor(Date.now() / 1000) - 5 }), code: 'expired_local' },
  ]
  for (const { card, code } of cases) {
    const client = makeClient({
      getChat: async () => chatWith(...(card ? [card] : [])),
      confirmAction: async () => ({ status: 'done', message: 'ok' }),
    })
    const service = createBookingService(contextFor(client))
    const { res, env } = await run(service, `confirm ${CHAT} ${ACT}`)
    assert.equal(res.kind, 'error', code)
    assert.equal(env.sent, 'no', code)
    assert.equal(env.error.code, code)
    assert.equal(client.count('confirmAction'), 0, code)
    assert.equal(client.count('getChat'), 1, code)
  }
})

test('decline shares the pending preflight gate and posts cancel', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    cancelAction: async () => ({ status: 'cancelled', message: '已放弃' }),
  })
  const service = createBookingService(contextFor(client))
  const blocked = await run(service, `decline ${CHAT} ${ACT}`)
  assert.equal(blocked.env.error.code, 'not_pending')
  assert.equal(client.count('cancelAction'), 0)

  const client2 = makeClient({
    getChat: async () => chatWith(bookingCard()),
    cancelAction: async () => ({ status: 'cancelled', message: '已放弃预约草稿。' }),
  })
  const service2 = createBookingService(contextFor(client2))
  const ok = await run(service2, `decline ${CHAT} ${ACT}`)
  assert.equal(ok.res.kind, 'success')
  assert.equal(ok.env.action.status, 'cancelled')
  assert.equal(ok.env.sent, 'yes')
  assert.equal(client2.count('cancelAction'), 1)
  assert.equal(client2.count('confirmAction'), 0)
})

test('a preflight GET failure is sent no and never posts', async () => {
  const client = makeClient({
    getChat: async () => { throw new EitError('service_unavailable', '服务端不可用', { status: 503 }) },
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `confirm ${CHAT} ${ACT}`)
  assert.equal(env.sent, 'no')
  assert.equal(client.count('confirmAction'), 0)
})

// ---------------------------------------------------------------------------
// confirm receipt branches
// ---------------------------------------------------------------------------

test('confirm maps every receipt status honestly', async () => {
  const statuses = ['done', 'unknown', 'failed', 'running', 'expired', 'cancelled', 'revoked']
  for (const status of statuses) {
    const client = makeClient({
      getChat: async () => chatWith(bookingCard()),
      confirmAction: async () => ({ status, message: `回执 ${status}` }),
    })
    const service = createBookingService(contextFor(client))
    const { res, env } = await run(service, `confirm ${CHAT} ${ACT}`)
    assert.equal(res.kind, 'success', status)
    assert.equal(env.sent, 'yes', status)
    assert.equal(env.action.status, status, status)
    assert.equal(env.receipt.status, status, status)
    assert.equal(env.action.id, ACT)
    assert.equal(env.action.kind, 'booking')
  }
})

test('confirm creates a one-use campus authorization without exposing the grant', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  )
  const public_key = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
  const campusEnvelope = 'fake-command-campus-envelope'
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    secureInputChallenge: async (payload, opts) => {
      assert.deepEqual(payload, { path: `/api/actions/${ACT}/confirm`, method: 'POST', purpose: 'grant' })
      assert.equal(opts.headers.cookie, `eit_session=${COOKIE}`)
      return { challenge: 'command-challenge', public_key }
    },
    confirmAction: async (id, opts) => {
      assert.equal(id, ACT)
      assert.match(opts.headers.authorization, /^EITCampus1 /)
      assert.ok(opts.secrets.includes(campusEnvelope))
      return { status: 'done', message: 'ok' }
    },
  })
  const service = createBookingService(contextFor(client, {
    credentials: { resolve: async () => JSON.stringify({ v: 1, cookie: COOKIE, campusEnvelope }) },
  }))
  const { res, env } = await run(service, `confirm ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.receipt.status, 'done')
  assert.equal(client.count('secureInputChallenge'), 1)
  assert.doesNotMatch(res.text, new RegExp(campusEnvelope))
})

test('an authorization challenge failure is sent no and never reaches confirm', async () => {
  const campusEnvelope = 'fake-command-campus-envelope'
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    secureInputChallenge: async () => { throw new EitError('network', `authorization failed ${campusEnvelope}`) },
    confirmAction: async () => ({ status: 'done', message: 'must not run' }),
  })
  const service = createBookingService(contextFor(client, {
    credentials: { resolve: async () => JSON.stringify({ v: 1, cookie: COOKIE, campusEnvelope }) },
  }))
  const { res, env } = await run(service, `confirm ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'error')
  assert.equal(env.sent, 'no')
  assert.equal(env.error.code, 'network')
  assert.equal(client.count('confirmAction'), 0)
  assert.doesNotMatch(res.text, new RegExp(campusEnvelope))
})

test('a valid success envelope round-trips through decodeBookingEnvelope', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  const { res } = await run(service, `confirm ${CHAT} ${ACT}`)
  const decoded = decodeBookingEnvelope(res.text)
  assert.ok(decoded)
  assert.equal(decoded.v, 1)
  assert.equal(decoded.op, 'confirm')
  assert.equal(decoded.chatId, CHAT)
  assert.equal(decoded.sent, 'yes')
})

// ---------------------------------------------------------------------------
// withdraw / pick branches
// ---------------------------------------------------------------------------

test('withdraw preview→action auto-confirms the new booking_cancel in one command', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' }), cancelCard({ status: 'done' })),
    previewCancellation: async () => ({ action: cancelCard(), message: '请核对订单' }),
    confirmAction: async () => ({ status: 'done', message: '已撤回' }),
  })
  const service = createBookingService(contextFor(client))
  const { res, env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.sent, 'yes')
  assert.equal(env.action.kind, 'booking_cancel')
  assert.equal(env.action.id, CANCEL)
  assert.equal(env.action.status, 'done')
  assert.equal(env.receipt.status, 'done')
  assert.ok(Array.isArray(env.actions))
  // preview called with no order number; confirm targets the cancel card
  const preview = client.calls.find((c) => c.name === 'previewCancellation')
  assert.equal(preview.args[0], ACT)
  assert.equal(preview.args[1], undefined)
  const confirm = client.calls.find((c) => c.name === 'confirmAction')
  assert.equal(confirm.args[0], CANCEL)
  assert.equal(client.count('confirmAction'), 1)
})

test('withdraw choices branch stops and waits for pick (no confirm)', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => ({
      choices: [
        { order_number: 'ORD-1', venue: '体育馆', day: '2026-12-06', slots: '1号场 10:00-11:00', status: '已预约' },
        { order_number: 'ORD-2', venue: '体育馆', day: '2026-12-07', slots: '2号场 10:00-11:00', status: '已预约' },
      ],
      message: '有多笔订单符合条件，请选择订单编号。',
    }),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  const { res, env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.sent, 'yes')
  assert.equal(env.action.status, 'done') // booking unchanged
  assert.equal(env.choices.length, 2)
  assert.equal(env.choices[0].order_number, 'ORD-1')
  assert.equal(client.count('confirmAction'), 0)
})

test('withdraw action:null is already-cancelled, distinct from choices, and refreshes best-effort', async () => {
  let reads = 0
  const client = makeClient({
    getChat: async () => {
      reads += 1
      return chatWith(bookingCard({ status: reads === 1 ? 'done' : 'revoked' }))
    },
    previewCancellation: async () => ({ action: null, message: '学校记录显示这笔预约已取消。' }),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  const { res, env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.action, null)
  assert.equal(env.choices, undefined)
  assert.equal(env.sent, 'yes')
  assert.ok(Array.isArray(env.actions))
  assert.equal(env.actions[0].status, 'revoked') // C1 shown per server refresh, not local guess
  assert.equal(client.count('confirmAction'), 0)
  assert.equal(client.count('getChat'), 2) // preflight + best-effort refresh
})

test('pick reruns preview with the order number then confirms', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => ({ action: cancelCard(), message: '请核对' }),
    confirmAction: async () => ({ status: 'done', message: '已撤回' }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `pick ${CHAT} ${ACT} ORD-9`)
  const preview = client.calls.find((c) => c.name === 'previewCancellation')
  assert.equal(preview.args[0], ACT)
  assert.equal(preview.args[1], 'ORD-9')
  assert.equal(env.action.kind, 'booking_cancel')
  assert.equal(env.action.status, 'done')
  assert.equal(client.count('confirmAction'), 1)
})

test('withdraw requires booking done; non-done never previews', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'pending' })),
    previewCancellation: async () => ({ action: cancelCard(), message: 'x' }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(env.error.code, 'not_done')
  assert.equal(env.sent, 'no')
  assert.equal(client.count('previewCancellation'), 0)
})

test('withdraw preview 409 keeps booking done and is sent yes', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => { throw new EitError('http_status', '这张旧卡缺少场地或时间。', { status: 409 }) },
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(env.sent, 'yes')
  assert.equal(env.error.status, 409)
  assert.equal(env.action.status, 'done')
})

test('withdraw auto-confirm failure reports the cancel card unknown', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => ({ action: cancelCard(), message: 'x' }),
    confirmAction: async () => { throw new EitError('timeout', '请求超时', {}) },
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(env.sent, 'unknown')
  assert.equal(env.action.kind, 'booking_cancel')
  assert.equal(env.action.status, 'unknown')
  assert.equal(env.receipt.status, 'unknown')
})

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

test('check only posts receipt/check for unknown or running cards', async () => {
  for (const status of ['unknown', 'running']) {
    const client = makeClient({
      getChat: async () => chatWith(bookingCard({ status })),
      checkReceipt: async () => ({ status: 'done', message: '已从校方订单核实。' }),
    })
    const service = createBookingService(contextFor(client))
    const { res, env } = await run(service, `check ${CHAT} ${ACT}`)
    assert.equal(res.kind, 'success', status)
    assert.equal(env.sent, 'yes')
    assert.equal(env.receipt.status, 'done')
    assert.equal(env.action.status, 'done')
    assert.equal(client.count('checkReceipt'), 1)
  }
  for (const status of ['pending', 'done', 'failed', 'expired', 'cancelled', 'revoked']) {
    const client = makeClient({
      getChat: async () => chatWith(bookingCard({ status })),
      checkReceipt: async () => ({ status: 'done', message: 'x' }),
    })
    const service = createBookingService(contextFor(client))
    const { env } = await run(service, `check ${CHAT} ${ACT}`)
    assert.equal(env.error.code, 'not_checkable', status)
    assert.equal(env.sent, 'no')
    assert.equal(client.count('checkReceipt'), 0, status)
  }
})

test('check receipt unknown stays unknown; 404 is sent yes', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'unknown' })),
    checkReceipt: async () => ({ status: 'unknown', message: '还没有找到唯一对应的记录。' }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `check ${CHAT} ${ACT}`)
  assert.equal(env.receipt.status, 'unknown')
  assert.equal(env.action.status, 'unknown')
  assert.equal(env.sent, 'yes')

  const client2 = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'unknown' })),
    checkReceipt: async () => { throw new EitError('not_found', '未找到本账户的操作卡。', { status: 404 }) },
  })
  const service2 = createBookingService(contextFor(client2))
  const r2 = await run(service2, `check ${CHAT} ${ACT}`)
  assert.equal(r2.env.sent, 'yes')
  assert.equal(r2.env.error.code, 'not_found')
})

// ---------------------------------------------------------------------------
// refresh + inFlight
// ---------------------------------------------------------------------------

test('refresh returns all actions and is read-only (sent no)', async () => {
  const client = makeClient({ getChat: async () => chatWith(bookingCard(), cancelCard()) })
  const service = createBookingService(contextFor(client))
  const { res, env } = await run(service, `refresh ${CHAT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.sent, 'no')
  assert.equal(env.actions.length, 2)
  assert.deepEqual(env.inFlight, [])
  assert.equal(client.count('getChat'), 1)
  assert.equal(client.count('confirmAction'), 0)
})

test('refresh reports the chat in-flight actionIds while a confirm is locked', async () => {
  let releaseConfirm
  const gate = new Promise((resolve) => { releaseConfirm = resolve })
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => { await gate; return { status: 'done', message: 'ok' } },
  })
  const service = createBookingService(contextFor(client))
  const pending = service.run(`confirm ${CHAT} ${ACT}`) // acquires lock synchronously
  const during = await run(service, `refresh ${CHAT}`)
  assert.deepEqual(during.env.inFlight, [ACT])
  releaseConfirm()
  await pending
  const after = await run(service, `refresh ${CHAT}`)
  assert.deepEqual(after.env.inFlight, [])
})

test('refresh GET failure is sent no', async () => {
  const client = makeClient({ getChat: async () => { throw new EitError('network', '无法连接') } })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `refresh ${CHAT}`)
  assert.equal(env.sent, 'no')
  assert.equal(env.error.code, 'network')
})

// ---------------------------------------------------------------------------
// In-process lock: duplicate commands make zero new requests
// ---------------------------------------------------------------------------

test('duplicate confirm is blocked in-flight with zero new requests', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  const p1 = service.run(`confirm ${CHAT} ${ACT}`)
  const p2 = service.run(`confirm ${CHAT} ${ACT}`)
  const [r1, r2] = await Promise.all([p1, p2])
  const e2 = JSON.parse(r2.text)
  assert.equal(e2.error.code, 'in_flight')
  assert.equal(e2.sent, 'no')
  assert.equal(JSON.parse(r1.text).action.status, 'done')
  assert.equal(client.count('getChat'), 1)
  assert.equal(client.count('confirmAction'), 1)
})

test('confirm and decline share one lock group', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
    cancelAction: async () => ({ status: 'cancelled', message: 'x' }),
  })
  const service = createBookingService(contextFor(client))
  const p1 = service.run(`confirm ${CHAT} ${ACT}`)
  const p2 = service.run(`decline ${CHAT} ${ACT}`)
  const [, r2] = await Promise.all([p1, p2])
  assert.equal(JSON.parse(r2.text).error.code, 'in_flight')
  assert.equal(client.count('cancelAction'), 0)
})

test('withdraw and pick share one lock group', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => ({ action: cancelCard(), message: 'x' }),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  const p1 = service.run(`withdraw ${CHAT} ${ACT}`)
  const p2 = service.run(`pick ${CHAT} ${ACT} ORD-1`)
  const [, r2] = await Promise.all([p1, p2])
  assert.equal(JSON.parse(r2.text).error.code, 'in_flight')
  assert.equal(client.count('previewCancellation'), 1)
})

test('the lock is released after completion so a later command runs again', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService(contextFor(client))
  await run(service, `confirm ${CHAT} ${ACT}`)
  const second = await run(service, `confirm ${CHAT} ${ACT}`)
  // preflight now sees a pending card again (stub), so it posts again
  assert.equal(second.env.sent, 'yes')
  assert.equal(client.count('confirmAction'), 2)
})

// ---------------------------------------------------------------------------
// Failure classification: sent yes / unknown, no auto-retry
// ---------------------------------------------------------------------------

test('business POST 4xx is sent yes and leaves the card state unchanged', async () => {
  for (const status of [401, 403, 404, 409, 422]) {
    const client = makeClient({
      getChat: async () => chatWith(bookingCard()),
      confirmAction: async () => { throw new EitError(status === 401 || status === 403 ? 'unauthorized' : status === 404 ? 'not_found' : 'http_status', `拒绝 ${status}`, { status }) },
    })
    const service = createBookingService(contextFor(client))
    const { env } = await run(service, `confirm ${CHAT} ${ACT}`)
    assert.equal(env.sent, 'yes', status)
    assert.equal(env.error.status, status)
    assert.equal(env.action.status, 'pending', status)
    assert.equal(client.count('confirmAction'), 1, status) // no auto-retry
  }
})

test('business POST 5xx / timeout / network / abort is sent unknown with state unknown', async () => {
  const errors = [
    new EitError('service_unavailable', '不可用', { status: 503 }),
    new EitError('http_status', '错误', { status: 500 }),
    new EitError('timeout', '超时'),
    new EitError('network', '无法连接'),
    new EitError('aborted', '取消'),
  ]
  for (const error of errors) {
    const client = makeClient({
      getChat: async () => chatWith(bookingCard()),
      confirmAction: async () => { throw error },
    })
    const service = createBookingService(contextFor(client))
    const { env } = await run(service, `confirm ${CHAT} ${ACT}`)
    assert.equal(env.sent, 'unknown', error.code)
    assert.equal(env.action.status, 'unknown', error.code)
    assert.equal(env.receipt.status, 'unknown', error.code)
    assert.equal(client.count('confirmAction'), 1, error.code) // no auto-retry
  }
})

test('an aborted signal before any request is sent no', async () => {
  const client = makeClient({ getChat: async () => chatWith(bookingCard()) })
  const service = createBookingService(contextFor(client))
  const controller = new AbortController()
  controller.abort()
  const { env } = await run(service, `confirm ${CHAT} ${ACT}`, { signal: controller.signal })
  assert.equal(env.sent, 'no')
  assert.equal(env.error.code, 'aborted')
  assert.equal(client.calls.length, 0)
})

// ---------------------------------------------------------------------------
// Redaction and bounding
// ---------------------------------------------------------------------------

test('cookie value never appears in an envelope or error, even when echoed by the server', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ summary: `明细 eit_session=${COOKIE}` })),
    confirmAction: async () => { throw new EitError('http_status', `失败 eit_session=${COOKIE}`, { status: 500 }) },
  })
  const service = createBookingService(contextFor(client))
  const { res, env } = await run(service, `confirm ${CHAT} ${ACT}`)
  assert.ok(!res.text.includes(COOKIE))
  assert.ok(res.text.includes('[redacted]'))
  assert.equal(env.sent, 'unknown')
})

test('action cards and choices are bounded', async () => {
  const many = Array.from({ length: 30 }, (_, i) => bookingCard({ id: `act-${i}`, summary: 'x'.repeat(2000) }))
  const client = makeClient({ getChat: async () => chatWith(...many) })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `refresh ${CHAT}`)
  assert.equal(env.actions.length, 10)
  assert.ok(env.actions[0].summary.length <= 301)
  assert.ok(res_text_length(env) < 512 * 1024)
})

function res_text_length(env) { return JSON.stringify(env).length }

// ---------------------------------------------------------------------------
// Registration wiring
// ---------------------------------------------------------------------------

test('registerBookingCommand registers eit-booking with recordInput default and a working handler', async () => {
  const client = makeClient()
  let definition
  const ctx = { commands: { register: (def) => { definition = def; return () => {} } } }
  registerBookingCommand(ctx, contextFor(client))
  assert.equal(definition.name, BOOKING_COMMAND_NAME)
  assert.equal(definition.name, 'eit-booking')
  assert.notEqual(definition.recordInput, false) // default true preserved
  assert.equal(typeof definition.handler, 'function')
  const result = await definition.handler({ commandId: 'c1', rawInput: `keep ${CHAT} ${ACT}`, attachments: [], signal: undefined })
  assert.equal(result.kind, 'success')
  assert.equal(JSON.parse(result.text).op, 'keep')
  assert.equal(client.calls.length, 0)
})

test('registerBookingCommand requires the commands service', () => {
  assert.throws(() => registerBookingCommand({}, contextFor(makeClient())), /commands/)
  assert.throws(() => registerBookingCommand(null, contextFor(makeClient())), /commands/)
})

test('an abort during preflight prevents the business POST', async () => {
  const controller = new AbortController()
  const client = makeClient({
    getChat: async () => {
      controller.abort()
      return chatWith(bookingCard())
    },
    confirmAction: async () => ({ status: 'done' }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `confirm ${CHAT} ${ACT}`, { signal: controller.signal })
  assert.equal(env.sent, 'no')
  assert.equal(env.error.code, 'aborted')
  assert.equal(client.count('confirmAction'), 0)
})

test('an abort after cancellation preview prevents the follow-up confirm', async () => {
  const controller = new AbortController()
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => {
      controller.abort()
      return { action: cancelCard() }
    },
    confirmAction: async () => ({ status: 'done' }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `withdraw ${CHAT} ${ACT}`, { signal: controller.signal })
  assert.equal(env.sent, 'yes')
  assert.equal(env.error.code, 'aborted')
  assert.equal(client.count('confirmAction'), 0)
})

test('order choices retain the fields a user needs to distinguish bookings', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard({ status: 'done' })),
    previewCancellation: async () => ({
      choices: [{
        order_number: 'order-1', venue: '体育馆', day: '2099-01-01', start: '18:00',
        end: '19:00', court: '羽毛球场', ground: 'A1', can_cancel: true,
      }],
    }),
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `withdraw ${CHAT} ${ACT}`)
  assert.equal(env.choices[0].start, '18:00')
  assert.equal(env.choices[0].court, '羽毛球场')
  assert.equal(env.choices[0].ground, 'A1')
  assert.equal(env.choices[0].can_cancel, true)
})

test('an Origin or permission 403 is not misreported as an expired cookie', async () => {
  const client = makeClient({
    getChat: async () => chatWith(bookingCard()),
    confirmAction: async () => { throw new EitError('unauthorized', '来源无效', { status: 403 }) },
  })
  const service = createBookingService(contextFor(client))
  const { env } = await run(service, `confirm ${CHAT} ${ACT}`)
  assert.equal(env.error.status, 403)
  assert.match(env.userText, /来源或权限/)
  assert.doesNotMatch(env.userText, /会话已过期/)
})
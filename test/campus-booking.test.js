/**
 * Chat-free campus booking chain: prepare tool + card seed, the human
 * `/eit-booking` campus route, and the projection fold. Everything is mocked;
 * no test performs network I/O or creates a Nexus chat.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CAMPUS_CONTEXT_ID,
  createCampusClient,
  mapCampusActionView,
  mapCampusReceipt,
} from '../src/campus-client.js'
import { createBookingService } from '../src/commands/booking.js'
import { encodeBookingEnvelope } from '../src/booking-contract.js'
import { normalizeConfig } from '../src/config.js'
import { bookingEvent, foldBookingEvents } from '../src/projection.js'
import { buildToolDefinitions } from '../src/tools/index.js'
import {
  CAMPUS_BOOKING_DESCRIPTION,
  CAMPUS_BOOKING_STATUS_DESCRIPTION,
  CAMPUS_BOOKING_STATUS_OUTPUT_SCHEMA,
  CAMPUS_BOOKING_STATUS_PARAMETERS,
  CAMPUS_BOOKING_STATUS_TOOL_NAME,
  CAMPUS_BOOKING_TOOL_NAME,
  campusBookingPresentationMeta,
  mapCampusBookingStatusAction,
  renderCampusBookingPrepare,
  renderCampusBookingStatus,
  runCampusBookingPrepare,
  runCampusBookingStatus,
} from '../src/tools/campus-booking.js'
import { hangingFetch, jsonResponse, mockFetch } from './support.js'

const CAMPUS_BASE = 'http://127.0.0.1:8790'
const NEXUS_BASE = 'https://nexus.test'
const ACT = 'act-1'
const CANCEL = 'cancel-1'
const COOKIE = 'test-cookie-value-123456'

function settingsFor(overrides = {}) {
  return normalizeConfig({ baseUrl: NEXUS_BASE, ...overrides })
}

/** One campus ActionView, exactly as the service reports it. */
function actionView(overrides = {}) {
  return {
    actionId: ACT,
    kind: 'booking',
    status: 'pending',
    summary: '羽毛球馆 A1\n2026-12-08 18:00-19:00',
    expected: '羽毛球馆 A1 2026-12-08 18:00-19:00 20元',
    expires: Math.floor(Date.now() / 1000) + 600,
    schedule_check: { status: 'clear', message: '与课表不冲突' },
    result: null,
    ...overrides,
  }
}

function cancelView(overrides = {}) {
  return actionView({ actionId: CANCEL, kind: 'cancellation', summary: '取消预约', ...overrides })
}

/** Nexus client stub: any call is recorded and fails the test unless expected. */
function nexusStub(handlers = {}) {
  const calls = []
  const wrap = (name) => async (...args) => {
    calls.push({ name, args })
    if (!handlers[name]) throw new Error(`unexpected Nexus call: ${name}`)
    return handlers[name](...args)
  }
  return {
    calls,
    getChat: wrap('getChat'),
    confirmAction: wrap('confirmAction'),
    cancelAction: wrap('cancelAction'),
    previewCancellation: wrap('previewCancellation'),
    checkReceipt: wrap('checkReceipt'),
    secureInputChallenge: wrap('secureInputChallenge'),
  }
}

/** fetch stub routing on `METHOD pathname`; anything else fails the test. */
function campusFetch(routes) {
  return mockFetch((call) => {
    const key = `${call.init.method} ${call.url.pathname}`
    const handler = routes[key]
    if (!handler) throw new Error(`unexpected campus request ${key}`)
    return handler(call)
  })
}

function serviceWith(routes, config = {}) {
  const settings = settingsFor(config)
  const mock = campusFetch(routes)
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const nexus = nexusStub()
  let resolved = 0
  const credentials = { resolve: async () => { resolved += 1; return COOKIE } }
  const service = createBookingService({ settings, client: nexus, campusClient, credentials, env: {} })
  return { service, mock, nexus, settings, resolvedCount: () => resolved }
}

async function run(service, line, exec) {
  const res = await service.run(line, exec)
  assert.ok(res.kind === 'success' || res.kind === 'error', `bad kind ${res.kind}`)
  return { res, env: JSON.parse(res.text) }
}

/** Every recorded request must stay on the loopback campus service, chat-free. */
function assertCampusOnly(mock) {
  assert.ok(mock.calls.length > 0)
  for (const call of mock.calls) {
    assert.equal(call.url.origin, CAMPUS_BASE)
    assert.equal(call.url.pathname.startsWith('/api/chats'), false)
    assert.equal(call.url.pathname.startsWith('/api/v1/'), true)
    assert.equal(call.init.headers['x-eit-client'], 'eit-campus-agent')
    assert.equal(Object.hasOwn(call.init.headers, 'cookie'), false)
    assert.equal(Object.hasOwn(call.init.headers, 'authorization'), false)
  }
}

// ---------------------------------------------------------------------------
// ActionView mapping
// ---------------------------------------------------------------------------

test('ActionView maps onto the existing card shapes and receipts', () => {
  const booking = mapCampusActionView(actionView())
  assert.equal(booking.id, ACT)
  assert.equal(booking.kind, 'booking')
  assert.equal(booking.status, 'pending')
  const cancel = mapCampusActionView(cancelView({ status: 'done', result: '已取消' }))
  assert.equal(cancel.kind, 'booking_cancel')
  const declined = mapCampusActionView(actionView({ status: 'declined', result: '已放弃' }))
  assert.equal(declined.status, 'cancelled', 'declined reads as cancelled for the old UI')
  assert.equal(mapCampusActionView({ kind: 'booking' }), null)
  assert.equal(mapCampusActionView(null), null)

  assert.deepEqual(mapCampusReceipt(actionView({ status: 'done', result: '预约成功' })), { status: 'done', message: '预约成功' })
  assert.deepEqual(mapCampusReceipt(actionView({ status: 'declined', result: '' })), { status: 'cancelled', message: actionView().summary })
  assert.equal(mapCampusReceipt({ status: '' }), null)
})

// ---------------------------------------------------------------------------
// prepare tool
// ---------------------------------------------------------------------------

test('prepare POSTs the fixed draft request with the campus identity and seeds a campus card', async () => {
  const settings = settingsFor()
  const mock = mockFetch((call) => {
    assert.equal(call.url.origin, CAMPUS_BASE)
    assert.equal(call.url.pathname, '/api/v1/booking/prepare')
    assert.equal(call.init.method, 'POST')
    return jsonResponse(actionView())
  })
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const args = { venue: '羽毛球馆', day: '2026-12-08', court: 'A1', start: '18:00', until: '19:00', ground: '1号场' }
  const result = await runCampusBookingPrepare({ settings, campusClient }, args)

  assert.equal(mock.calls.length, 1, 'one prepare POST, no chat and no extra reads')
  const init = mock.calls[0].init
  assert.equal(init.headers['x-eit-client'], 'eit-campus-agent')
  assert.equal(init.headers.origin, CAMPUS_BASE)
  assert.equal(Object.hasOwn(init.headers, 'cookie'), false)
  assert.deepEqual(JSON.parse(init.body), {
    venue: '羽毛球馆',
    day: '2026-12-08',
    court: 'A1',
    start: '18:00',
    ground: '1号场',
    until: '19:00',
    only_if_no_class: false,
    include_schedule: true,
  })

  assert.equal(result.ok, true)
  assert.equal(result.action.id, ACT)
  assert.equal(result.action.kind, 'booking')
  assert.equal(result.action.status, 'pending')
  assert.equal(result.action.expected, actionView().expected)
  assert.equal(result.request.include_schedule, true)
  assert.equal(result.request.only_if_no_class, false)

  // The registered tool wires the same seed through output.presentationMeta.
  const definitions = buildToolDefinitions({ settings, client: nexusStub(), campusClient })
  const tool = definitions.find((item) => item.name === CAMPUS_BOOKING_TOOL_NAME)
  assert.ok(tool, 'prepare tool is registered without enableChat')
  assert.equal(Object.hasOwn(tool, 'isConcurrencySafe'), false)
  const meta = tool.output.presentationMeta(args, result)
  assert.deepEqual(meta, campusBookingPresentationMeta(args, result))
  assert.equal(meta.v, 1)
  assert.equal(meta.chatId, 'campus')
  assert.equal(meta.cards.length, 1)
  assert.equal(meta.cards[0].id, ACT)
  assert.equal(meta.cards[0].kind, 'booking')
  assert.equal(Object.hasOwn(meta.cards[0], 'expected'), false, 'expected is model text, not a card field')

  const text = renderCampusBookingPrepare(result)[0].text
  assert.match(text, /停止/)
  assert.match(text, /等待用户/)
  assert.match(text, /确认提交/)
  assert.match(text, /不可信/)
})

test('prepare validates arguments before any request', async () => {
  const settings = settingsFor()
  const mock = mockFetch(() => jsonResponse(actionView()))
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const base = { venue: '羽毛球馆', day: '2026-12-08', court: 'A1', start: '18:00', ground: '1号场' }
  const bad = [
    { ...base, day: '2026-02-30' },
    { ...base, start: '' },
    { ...base, until: '17:00' },
    { ...base, court: '' },
    { ...base, ground: '' },
    { ...base, include_schedule: 'yes' },
  ]
  for (const args of bad) {
    await assert.rejects(runCampusBookingPrepare({ settings, campusClient }, args), (error) => {
      assert.equal(error.code, 'invalid_arguments')
      return true
    })
  }
  assert.equal(mock.calls.length, 0)
})

test('a failed prepare is reported once, never retried, and seeds no card', async () => {
  const settings = settingsFor()
  const mock = mockFetch(() => { throw new Error('socket hang up') })
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runCampusBookingPrepare({ settings, campusClient }, {
    venue: '羽毛球馆', day: '2026-12-08', court: 'A1', start: '18:00', ground: '1号场',
  })
  assert.equal(mock.calls.length, 1, 'no retry after an unknown outcome')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'campus_unreachable')
  assert.equal(result.action, undefined)
  assert.deepEqual(campusBookingPresentationMeta({}, result), { v: 1, chatId: 'campus', cards: [] })
  const text = renderCampusBookingPrepare(result)[0].text
  assert.match(text, /不会自动重试/)
  assert.match(text, /刷新核对/)
})

// ---------------------------------------------------------------------------
// booking status tool: re-read a card a human may have already clicked
// ---------------------------------------------------------------------------

test('status maps bounded action views, caps at ten, and drops private fields', async () => {
  const settings = settingsFor()
  const many = Array.from({ length: 12 }, (_, index) => ({
    ...actionView({
      actionId: `act-${index}`,
      status: index === 1 ? 'declined' : 'pending',
      summary: index === 2 ? '验证 cookie=super-secret-value 不会外泄' : `羽毛球馆 A1 #${index}`,
      result: index === 4 ? '已确认' : null,
      schedule_check: index === 0 ? { status: 'clear', message: '与课表不冲突' } : null,
    }),
    // Private/unknown fields a hostile or future service might include.
    args: { venue: '羽毛球馆', start: '18:00' },
    order_number: 'ORD-SECRET-1',
    cookie: 'eit_session=leaked-cookie-value',
    internal_note: 'internal-only',
  }))
  const mock = mockFetch((call) => {
    assert.equal(call.init.method, 'GET')
    assert.equal(call.url.origin, CAMPUS_BASE)
    assert.equal(call.url.pathname, '/api/v1/actions')
    assert.equal(call.init.headers['x-eit-client'], 'eit-campus-agent')
    assert.equal(Object.hasOwn(call.init.headers, 'cookie'), false)
    return jsonResponse({ actions: many })
  })
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runCampusBookingStatus({ settings, campusClient })

  assert.equal(result.ok, true)
  assert.equal(result.baseUrl, CAMPUS_BASE)
  assert.equal(typeof result.fetched_at, 'string')
  assert.equal(result.actions.length, 10, 'the newest ten actions only')
  assert.equal(mock.calls.length, 1, 'one read, no extra requests')
  assert.equal(mock.calls.some((call) => call.init.method !== 'GET'), false, 'status never writes')

  const allowed = new Set(['id', 'kind', 'status', 'summary', 'result', 'expires', 'schedule_check'])
  for (const action of result.actions) {
    for (const key of Object.keys(action)) assert.ok(allowed.has(key), `unexpected field ${key}`)
  }
  assert.deepEqual(result.actions[0], {
    id: 'act-0',
    kind: 'booking',
    status: 'pending',
    summary: '羽毛球馆 A1 #0',
    expires: actionView().expires,
    schedule_check: { status: 'clear', message: '与课表不冲突' },
  })
  assert.equal(result.actions[1].status, 'declined', 'status tool preserves the raw service status')
  assert.equal(result.actions[4].result, '已确认')
  assert.equal(Object.hasOwn(result.actions[0], 'expected'), false, 'confirm text is never exposed')
  assert.equal(result.actions[9].id, 'act-9')

  const serialized = JSON.stringify(result)
  for (const privateField of ['"args"', '"order_number"', '"cookie"', '"internal_note"', 'ORD-SECRET-1', 'leaked-cookie-value']) {
    assert.equal(serialized.includes(privateField), false, `private field leaked: ${privateField}`)
  }
  assert.match(result.actions[2].summary, /\[redacted\]/)
  assert.equal(result.actions[2].summary.includes('super-secret-value'), false)

  assert.equal(mapCampusBookingStatusAction({ kind: 'booking' }), null, 'an action without an id is dropped')
  assert.equal(mapCampusBookingStatusAction(null), null)
  const rawDeclined = mapCampusBookingStatusAction(actionView({ status: 'declined', result: '已放弃草稿' }))
  assert.equal(rawDeclined.status, 'declined')
  assert.equal(rawDeclined.result, '已放弃草稿')
  const rawCancellation = mapCampusBookingStatusAction(cancelView({ status: 'done', result: '已取消' }))
  assert.equal(rawCancellation.kind, 'cancellation')
})

test('status fails once on a gateway error without retrying or writing', async () => {
  const settings = settingsFor()
  const mock = mockFetch(() => jsonResponse({ detail: 'upstream unavailable' }, { status: 502 }))
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runCampusBookingStatus({ settings, campusClient })

  assert.equal(mock.calls.length, 1, 'no retry after a gateway failure')
  assert.equal(mock.calls[0].init.method, 'GET')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'service_unavailable')
  assert.equal(result.error.status, 502)
  assert.match(result.error.message, /HTTP 502/)
  assert.deepEqual(result.actions, [])
  const text = renderCampusBookingStatus(result)[0].text
  assert.match(text, /核对失败/)
  assert.match(text, /不会自动重试/)
})

test('status honours an aborted signal before and during the request', async () => {
  const settings = settingsFor()
  const before = mockFetch(() => jsonResponse({ actions: [] }))
  const beforeClient = createCampusClient({ settings, fetchImpl: before.fetchImpl })
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    runCampusBookingStatus({ settings, campusClient: beforeClient }, { signal: preAborted.signal }),
    (error) => {
      assert.equal(error.code, 'aborted')
      return true
    },
  )
  assert.equal(before.calls.length, 0, 'a cancelled call sends nothing')

  const hanging = hangingFetch()
  const duringClient = createCampusClient({ settings, fetchImpl: hanging.fetchImpl })
  const controller = new AbortController()
  const pending = runCampusBookingStatus({ settings, campusClient: duringClient }, { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
  assert.equal(hanging.calls.length, 1, 'abort does not trigger a retry')
  assert.equal(hanging.calls[0].init.method, 'GET')
})

test('the status tool is registered parameterless, read-only, and seeds no card', async () => {
  const settings = settingsFor()
  const mock = mockFetch(() => jsonResponse({ actions: [actionView({ status: 'done', result: '预约成功' })] }))
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const definitions = buildToolDefinitions({ settings, client: nexusStub(), campusClient })
  const tool = definitions.find((item) => item.name === CAMPUS_BOOKING_STATUS_TOOL_NAME)
  assert.ok(tool, 'status tool is registered without enableChat')
  assert.equal(tool.isConcurrencySafe(), true)
  assert.deepEqual(tool.parameters, CAMPUS_BOOKING_STATUS_PARAMETERS)
  assert.deepEqual(tool.parameters.required, [])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.output.presentationMeta, undefined, 'a re-read never reseeds or rewrites a card')
  assert.equal(CAMPUS_BOOKING_STATUS_OUTPUT_SCHEMA.properties.actions.items.additionalProperties, false)
  assert.equal(CAMPUS_BOOKING_STATUS_OUTPUT_SCHEMA.properties.actions.items.properties.args, undefined)

  const value = await tool.execute(undefined, {})
  assert.equal(value.ok, true)
  assert.equal(value.actions[0].status, 'done')
  const rendered = tool.output.render(undefined, value)
  assert.match(rendered[0].text, /预约成功/)
  assert.match(rendered[0].text, /不会自动给模型发新一轮消息/)
  assert.match(CAMPUS_BOOKING_STATUS_DESCRIPTION, /已放弃/)
  assert.match(CAMPUS_BOOKING_STATUS_DESCRIPTION, /pending/)
  assert.match(CAMPUS_BOOKING_DESCRIPTION, /eit_campus_booking_status/, 'prepare points at the status check')
  assert.equal(mock.calls.every((call) => call.init.method === 'GET'), true)
})

// ---------------------------------------------------------------------------
// human command: campus route
// ---------------------------------------------------------------------------

test('confirm campus uses the fixed action id, no body, no Nexus credential or chat', async () => {
  const { service, mock, nexus, resolvedCount } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView()] }),
    'POST /api/v1/actions/act-1/confirm': (call) => {
      assert.equal(call.init.body, undefined, 'confirm sends only the path id')
      return jsonResponse(actionView({ status: 'done', result: '预约成功' }))
    },
  })
  const { res, env } = await run(service, `confirm ${CAMPUS_CONTEXT_ID} ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.chatId, 'campus')
  assert.equal(env.actionId, ACT)
  assert.equal(env.sent, 'yes')
  assert.equal(env.action.status, 'done')
  assert.equal(env.receipt.status, 'done')
  assert.equal(env.userText, '已提交预约，请选择是否撤回。')
  assert.equal(nexus.calls.length, 0, 'no Nexus call, including secureInputChallenge')
  assert.equal(resolvedCount(), 0, 'campus never resolves Nexus credentials')
  assertCampusOnly(mock)
})

test('decline campus maps the declined receipt to cancelled for the old UI', async () => {
  const { service, mock, nexus } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView()] }),
    'POST /api/v1/actions/act-1/decline': (call) => {
      assert.equal(call.init.body, undefined)
      return jsonResponse(actionView({ status: 'declined', result: '已放弃草稿' }))
    },
  })
  const { res, env } = await run(service, `decline campus ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.action.status, 'cancelled')
  assert.equal(env.receipt.status, 'cancelled')
  assert.equal(env.userText, '已放弃预约草稿。')
  assert.equal(nexus.calls.length, 0)
  assertCampusOnly(mock)
})

test('withdraw campus confirms the cancel card and reports the revoked source', async () => {
  let reads = 0
  const { service, mock, nexus } = serviceWith({
    'GET /api/v1/actions': () => {
      reads += 1
      return jsonResponse(reads === 1
        ? { actions: [actionView({ status: 'done', result: '预约成功' })] }
        : { actions: [actionView({ status: 'revoked', result: '预约成功' }), cancelView({ status: 'done', result: '已取消' })] })
    },
    'POST /api/v1/actions/act-1/cancellation/prepare': (call) => {
      assert.deepEqual(JSON.parse(call.init.body), {})
      return jsonResponse({ action: cancelView(), message: '请复核取消预览' })
    },
    'POST /api/v1/actions/cancel-1/confirm': (call) => {
      assert.equal(call.init.body, undefined)
      return jsonResponse(cancelView({ status: 'done', result: '已取消' }))
    },
  })
  const { res, env } = await run(service, `withdraw campus ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.action.id, CANCEL)
  assert.equal(env.action.kind, 'booking_cancel')
  assert.equal(env.action.status, 'done')
  assert.equal(env.userText, '已撤回预约。')
  assert.deepEqual(
    env.actions.map((card) => [card.id, card.status]),
    [[ACT, 'revoked'], [CANCEL, 'done']],
    'the refresh reports the revoked source, so the card can leave 已提交',
  )
  assert.equal(nexus.calls.length, 0)
  assertCampusOnly(mock)
})

test('withdraw campus with multiple orders returns choices and never confirms', async () => {
  const { service, mock } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView({ status: 'done' })] }),
    'POST /api/v1/actions/act-1/cancellation/prepare': () => jsonResponse({
      choices: [
        { order_number: 'ORD-1', venue: '羽毛球馆', day: '2026-12-08', slots: '18:00-19:00', can_cancel: true },
        { order_number: 'ORD-2', venue: '羽毛球馆', day: '2026-12-09', slots: '18:00-19:00', can_cancel: true },
      ],
      message: '有多笔可取消订单，请选择一笔。',
    }),
  })
  const { res, env } = await run(service, `withdraw campus ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.sent, 'yes')
  assert.equal(env.choices.length, 2)
  assert.equal(env.choices[0].order_number, 'ORD-1')
  assert.equal(env.userText, '有多笔可取消订单，请选择一笔。')
  assert.equal(mock.calls.some((call) => call.url.pathname.endsWith('/confirm')), false)
  assertCampusOnly(mock)
})

test('withdraw campus already-cancelled reports action null with a refresh', async () => {
  let reads = 0
  const { service, mock } = serviceWith({
    'GET /api/v1/actions': () => {
      reads += 1
      return jsonResponse(reads === 1
        ? { actions: [actionView({ status: 'done' })] }
        : { actions: [actionView({ status: 'revoked' })] })
    },
    'POST /api/v1/actions/act-1/cancellation/prepare': () => jsonResponse({ action: null, message: '校方记录显示该预约已取消。' }),
  })
  const { res, env } = await run(service, `withdraw campus ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.action, null)
  assert.equal(env.userText, '校方记录显示该预约已取消。')
  assert.deepEqual(
    env.actions.map((card) => [card.id, card.status]),
    [[ACT, 'revoked']],
    'an already-cancelled source is still reported so the visible card can settle',
  )
  assert.equal(mock.calls.some((call) => call.url.pathname.endsWith('/confirm')), false)
  assertCampusOnly(mock)
})

test('pick campus forwards the chosen order number in the preview body', async () => {
  const { service, mock } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView({ status: 'done' })] }),
    'POST /api/v1/actions/act-1/cancellation/prepare': (call) => {
      assert.deepEqual(JSON.parse(call.init.body), { order_number: 'ORD-9' })
      return jsonResponse({ action: cancelView(), message: '请复核' })
    },
    'POST /api/v1/actions/cancel-1/confirm': () => jsonResponse(cancelView({ status: 'done', result: '已取消' })),
  })
  const { res, env } = await run(service, `pick campus ${ACT} ORD-9`)
  assert.equal(res.kind, 'success')
  assert.equal(env.action.status, 'done')
  assertCampusOnly(mock)
})

test('refresh campus reports every stored state so a visible card can settle', async () => {
  const { service, mock } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({
      actions: [
        actionView({ status: 'pending' }),
        actionView({ actionId: 'act-done', status: 'done' }),
        actionView({ actionId: 'act-unknown', status: 'unknown' }),
        actionView({ actionId: 'act-running', status: 'running' }),
        actionView({ actionId: 'act-revoked', status: 'revoked' }),
        actionView({ actionId: 'act-declined', status: 'declined' }),
        actionView({ actionId: 'act-expired', status: 'expired' }),
        cancelView({ actionId: 'cancel-pending', status: 'pending' }),
        cancelView({ actionId: 'cancel-unknown', status: 'unknown' }),
        cancelView({ actionId: 'cancel-done', status: 'done' }),
      ],
    }),
  })
  const { res, env } = await run(service, 'refresh campus')
  assert.equal(res.kind, 'success')
  assert.equal(env.sent, 'no')
  // Terminal states travel with the refresh: the projection drops the ones this
  // session never showed, but a card already on screen must be able to say 已撤回.
  assert.deepEqual(env.actions.map((card) => [card.kind, card.status]), [
    ['booking', 'pending'],
    ['booking', 'done'],
    ['booking', 'unknown'],
    ['booking', 'running'],
    ['booking', 'revoked'],
    ['booking', 'cancelled'],
    ['booking', 'expired'],
    ['booking_cancel', 'pending'],
    ['booking_cancel', 'unknown'],
    ['booking_cancel', 'done'],
  ])
  assert.equal(mock.calls.length, 1)
  assertCampusOnly(mock)
})

test('campus business operations use the longer round timeout instead of the read timeout', async () => {
  const { service, mock } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView()] }),
    'POST /api/v1/actions/act-1/confirm': async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return jsonResponse(actionView({ status: 'done', result: '预约成功' }))
    },
  }, { timeoutMs: 5, chatTimeoutMs: 200 })

  const { res, env } = await run(service, `confirm campus ${ACT}`)

  assert.equal(res.kind, 'success')
  assert.equal(env.receipt.status, 'done')
  assert.equal(mock.calls.length, 2)
  assertCampusOnly(mock)
})

test('an unknown confirm outcome is reported once and never retried', async () => {
  const { service, mock, nexus } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView()] }),
    'POST /api/v1/actions/act-1/confirm': () => { throw new Error('socket hang up') },
  })
  const { res, env } = await run(service, `confirm campus ${ACT}`)
  assert.equal(res.kind, 'error')
  assert.equal(env.sent, 'unknown')
  assert.equal(env.receipt.status, 'unknown')
  assert.equal(env.action.status, 'unknown')
  assert.match(env.userText, /不要重复提交/)
  assert.equal(mock.calls.filter((call) => call.init.method === 'POST').length, 1, 'exactly one POST, no retry')
  assert.equal(nexus.calls.length, 0)
  assertCampusOnly(mock)
})

test('campus gates still block non-pending and non-done cards before any POST', async () => {
  const { service, mock } = serviceWith({
    'GET /api/v1/actions': () => jsonResponse({ actions: [actionView({ status: 'done' })] }),
  })
  const confirm = await run(service, `confirm campus ${ACT}`)
  assert.equal(confirm.env.error.code, 'not_pending')
  assert.equal(confirm.env.sent, 'no')
  const withdraw = await run(service, `withdraw campus act-missing`)
  assert.equal(withdraw.env.error.code, 'action_not_found')
  assert.equal(mock.calls.some((call) => call.init.method === 'POST'), false)
})

test('a campus command without a campus client fails with invalid_config and zero requests', async () => {
  const settings = settingsFor()
  const nexus = nexusStub()
  const service = createBookingService({ settings, client: nexus, credentials: { resolve: async () => COOKIE }, env: {} })
  const { res, env } = await run(service, `confirm campus ${ACT}`)
  assert.equal(res.kind, 'error')
  assert.equal(env.sent, 'no')
  assert.equal(env.error.code, 'invalid_config')
  assert.equal(nexus.calls.length, 0)
})

test('a non-campus chatId keeps the original Nexus behavior with cookie and authorization path', async () => {
  const settings = settingsFor()
  const mock = campusFetch({})
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const nexus = nexusStub({
    getChat: async () => ({
      actions: [{ id: ACT, kind: 'booking', status: 'pending', summary: '旧链路草稿', expires: Math.floor(Date.now() / 1000) + 600 }],
    }),
    confirmAction: async () => ({ status: 'done', message: 'ok' }),
  })
  const service = createBookingService({
    settings, client: nexus, campusClient, credentials: { resolve: async () => COOKIE }, env: {},
  })
  const { res, env } = await run(service, `confirm chat-1 ${ACT}`)
  assert.equal(res.kind, 'success')
  assert.equal(env.chatId, 'chat-1')
  assert.equal(env.action.status, 'done')
  assert.deepEqual(nexus.calls.map((call) => call.name), ['getChat', 'confirmAction'])
  for (const call of nexus.calls) {
    const opts = call.args[call.args.length - 1]
    assert.equal(opts.headers.cookie, `eit_session=${COOKIE}`)
  }
  assert.equal(mock.calls.length, 0, 'the campus service is untouched for Nexus chats')
})

// ---------------------------------------------------------------------------
// projection: the campus seed and command lifecycle fold like the old cards
// ---------------------------------------------------------------------------

function seedEvent(seq, meta, toolName) {
  const callId = `call-${seq}`
  return bookingEvent(seq, 'tool/result', {
    turn: 0,
    step: 1,
    message: {
      role: 'tool',
      id: `msg-${seq}`,
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      name: toolName,
    },
    meta,
  }, { surfaceOp: 'append', sourceEventSeqs: [] })
}

test('the prepare seed folds under chats.campus and a confirm envelope settles it', () => {
  const card = {
    id: ACT,
    kind: 'booking',
    status: 'pending',
    summary: '羽毛球馆 A1\n2026-12-08 18:00-19:00',
    expires: Math.floor(Date.now() / 1000) + 600,
    schedule_check: { status: 'clear', message: '与课表不冲突' },
  }
  const seed = seedEvent(0, { v: 1, chatId: 'campus', cards: [card] }, CAMPUS_BOOKING_TOOL_NAME)
  let state = foldBookingEvents([seed])
  assert.equal(state.chats.campus.actions.length, 1)
  assert.equal(state.chats.campus.actions[0].id, ACT)
  assert.equal(state.chats.campus.actions[0].status, 'pending')

  state = foldBookingEvents([
    bookingEvent(1, 'command/run', { commandId: 'cmd-1', name: 'eit-booking', args: ` confirm campus ${ACT}`, source: { kind: 'user' } }),
  ], { state })
  assert.equal(state.chats.campus.overlays[ACT].pending.length, 1)

  const done = bookingEvent(2, 'command/done', {
    commandId: 'cmd-1',
    kind: 'success',
    text: encodeBookingEnvelope({
      op: 'confirm', chatId: 'campus', actionId: ACT, sent: 'yes', userText: '已提交预约，请选择是否撤回。',
      action: { ...card, status: 'done', result: '预约成功' },
      receipt: { status: 'done', message: '预约成功' },
    }),
  })
  state = foldBookingEvents([done], { state })
  assert.equal(state.chats.campus.actions[0].status, 'done')
  assert.equal(state.chats.campus.actions[0].result, '预约成功')
  assert.deepEqual(state.chats.campus.overlays[ACT].pending, [])
})

test('campus seeds and old Nexus chat seeds coexist without touching each other', () => {
  const campusCard = { id: ACT, kind: 'booking', status: 'pending', summary: '校园草稿' }
  const chatCard = { id: 'old-1', kind: 'booking', status: 'pending', summary: '旧聊天草稿' }
  const state = foldBookingEvents([
    seedEvent(0, { v: 1, chatId: 'chat-1', cards: [chatCard] }, 'eit_nexus_chat'),
    seedEvent(1, { v: 1, chatId: 'campus', cards: [campusCard] }, CAMPUS_BOOKING_TOOL_NAME),
  ])
  assert.equal(state.chats['chat-1'].actions[0].id, 'old-1')
  assert.equal(state.chats.campus.actions[0].id, ACT)
  // A foreign tool name still seeds nothing, even with a campus-shaped meta.
  const same = foldBookingEvents([
    seedEvent(2, { v: 1, chatId: 'campus', cards: [{ id: 'zz', kind: 'booking', status: 'pending' }] }, 'eit_nexus_search'),
  ], { state })
  assert.equal(same, state)
})
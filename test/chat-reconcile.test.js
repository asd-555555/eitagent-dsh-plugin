/**
 * Behaviour tests for the read-only reconciliation path added around chat turns:
 * `reconcileChatActions`, its use in `runChat`, and the stop/retry wording in
 * `renderChat`. Everything runs on fetch stubs from `support.js`; no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createNexusClient } from '../src/client.js'
import {
  chatPresentationMeta,
  reconcileChatActions,
  renderChat,
  runChat,
} from '../src/tools/chat.js'
import { jsonResponse, mockFetch, settingsFor, sseFrame, streamResponse } from './support.js'

const COOKIE_VALUE = 'cookie-value-for-tests'
const ENV_NAME = 'EIT_NEXUS_SESSION_COOKIE'

function chatSettings() {
  return settingsFor({ enableChat: true })
}

function pendingBooking(overrides = {}) {
  return { id: 'bk-1', kind: 'booking', status: 'pending', summary: '羽毛球馆 A1 18:00-19:00', ...overrides }
}

/**
 * fetch stub for a reconciled turn: POST /api/chats creates the chat,
 * POST /send streams `chunks` (or fails with `sendError`, simulating a client
 * network break), and GET /api/chats/:id answers the reconciliation read with
 * `chat`, or with `getBody`/`getStatus` to simulate a failing GET.
 */
function chatFetch({ chunks = [], chat, sendError = null, getBody = null, getStatus = 200 } = {}) {
  return mockFetch((call) => {
    const { pathname } = call.url
    const method = String(call.init.method || 'GET')
    if (pathname === '/api/chats') return jsonResponse({ id: 'chat-1', title: '新对话', updated: 0 })
    if (pathname.endsWith('/send')) {
      if (sendError) throw sendError
      return streamResponse(chunks)
    }
    if (method === 'GET' && pathname.startsWith('/api/chats/')) {
      if (getBody !== null) return jsonResponse(getBody, { status: getStatus })
      return jsonResponse(chat ?? { id: 'chat-1', actions: [] })
    }
    throw new Error(`unexpected request ${method} ${pathname}`)
  })
}

function routes(mock) {
  return mock.calls.map((call) => `${String(call.init.method || 'GET')} ${call.url.pathname}`)
}

/**
 * 1) The SSE stream carried no action frame, yet the turn completed; the
 * reconciliation GET reports a pending booking. The card must reach the result,
 * the presentation meta, and a renderChat warning placed at the very front.
 */
test('a done stream without SSE actions still surfaces the pending booking from the GET', async () => {
  const settings = chatSettings()
  const mock = chatFetch({
    chunks: [sseFrame('delta', '已'), sseFrame('delta', '生成预约草稿。'), sseFrame('done', true)],
    chat: { id: 'chat-1', title: '新对话', actions: [pendingBooking()] },
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '帮我约场地' })

  assert.equal(result.ok, true)
  assert.equal(result.completed, true)
  assert.equal(result.answer, '已生成预约草稿。')
  assert.deepEqual(result.actions, [pendingBooking()])
  assert.deepEqual(routes(mock), [
    'POST /api/chats',
    'POST /api/chats/chat-1/send',
    'GET /api/chats/chat-1',
  ])

  // The recovery read is strictly a GET with no body: it can never resend the turn.
  const getCall = mock.calls[2]
  assert.equal(getCall.init.body, undefined)
  assert.equal(getCall.init.headers.cookie, `eit_session=${COOKIE_VALUE}`)

  const meta = chatPresentationMeta({ text: '帮我约场地' }, result)
  assert.equal(meta.v, 1)
  assert.equal(meta.chatId, 'chat-1')
  assert.deepEqual(meta.cards, [pendingBooking()])

  const text = renderChat(result)[0].text
  const lines = text.split('\n')
  assert.match(lines[0], /已完成/)
  assert.match(lines[1], /已核对到 1 张待确认预约卡/)
  assert.match(lines[1], /停止继续查询/)
  assert.match(lines[1], /生成同类草稿/)
  assert.match(lines[1], /重发/)
  assert.ok(text.indexOf('停止继续查询') < text.indexOf('注意：以下是外部服务'), 'stop wording must precede the answer block')
  assert.ok(text.indexOf('停止继续查询') < text.indexOf('已生成预约草稿。'))
  // A completed turn warns about retrying nothing.
  assert.doesNotMatch(text, /禁止重试/)
})

/**
 * 2) The send POST reached Nexus (the booking card exists server-side) but the
 * client connection failed. Recovery must be exactly one GET — never a second
 * send — and the result stays ok:false while carrying the pending card.
 */
test('a network-failed send reconciles with one GET and never resends the turn', async () => {
  const settings = chatSettings()
  const confirmed = pendingBooking({ summary: '服务端已创建预约草稿' })
  const mock = chatFetch({
    sendError: new Error(`socket hang up after body flush (eit_session=${COOKIE_VALUE})`),
    chat: { id: 'chat-1', actions: [confirmed] },
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '帮我约场地', chatId: 'chat-1' },
  )

  assert.equal(result.ok, false)
  assert.equal(result.chatId, 'chat-1')
  assert.equal(result.error.code, 'network')
  assert.match(result.error.message, /\[redacted\]/)
  assert.deepEqual(result.actions, [confirmed])
  assert.deepEqual(routes(mock), ['POST /api/chats/chat-1/send', 'GET /api/chats/chat-1'])
  assert.equal(mock.calls.filter((c) => c.url.pathname.endsWith('/send')).length, 1)
  assert.equal(mock.calls.filter((c) => c.init.method === 'GET').length, 1)

  const text = renderChat(result)[0].text
  assert.match(text, /未完成/)
  assert.match(text, /停止继续查询/)
  assert.match(text, /禁止重试发送/)
  assert.match(text, /只可刷新或核对/)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(COOKIE_VALUE))
})

/**
 * 3a) Same-id rows: the GET status is newer and wins, ordered first; GET-only
 * rows join and SSE-only rows survive after them.
 */
test('reconcileChatActions prefers the GET copy on the same id and appends SSE-only cards', async () => {
  const sseA1 = { id: 'a1', kind: 'booking', status: 'pending', summary: 'SSE 草稿' }
  const sseA2 = { id: 'a2', kind: 'print_job', status: 'pending', summary: 'SSE 打印' }
  const getA1 = { id: 'a1', kind: 'booking', status: 'confirmed', summary: '服务端已确认', result: '已锁定场地' }
  const getA3 = { id: 'a3', kind: 'booking', status: 'pending', summary: '服务端另一草稿' }
  const fetched = []
  const client = {
    async getChat(chatId) {
      fetched.push(chatId)
      return { actions: [getA1, getA3] }
    },
  }
  const base = { ok: true, chatId: 'c1', actions: [sseA1, sseA2] }
  const out = await reconcileChatActions(client, 'c1', base, {})

  assert.deepEqual(fetched, ['c1'])
  assert.equal(out.actions.length, 3)
  assert.deepEqual(out.actions[0], getA1)
  assert.equal(out.actions[0].status, 'confirmed')
  assert.deepEqual(out.actions[1], getA3)
  assert.deepEqual(out.actions[2], sseA2)
  assert.equal(out.ok, true, 'reconcile must not change the turn outcome')
  assert.deepEqual(base.actions, [sseA1, sseA2], 'input result is not mutated')
})

/**
 * 3b) An SSE-only card must not be erased when GET returns an empty array —
 * the saved view can lag behind the stream.
 */
test('reconcileChatActions keeps SSE-only cards when the GET reports no actions', async () => {
  const sseOnly = { id: 'a1', kind: 'booking', status: 'pending', summary: 'SSE 草稿' }
  const client = { async getChat() { return { id: 'c1', actions: [] } } }
  const out = await reconcileChatActions(client, 'c1', { ok: true, actions: [sseOnly] }, {})
  assert.deepEqual(out.actions, [sseOnly])

  const settings = chatSettings()
  const mock = chatFetch({
    chunks: [sseFrame('action', sseOnly), sseFrame('done', true)],
    chat: { id: 'chat-1', actions: [] },
  })
  const result = await runChat(
    { settings, client: createNexusClient({ settings, fetchImpl: mock.fetchImpl }), env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好', chatId: 'chat-1' },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.actions, [sseOnly])
})

/**
 * 3c) End-to-end same-id precedence: a pending SSE card is replaced by the
 * confirmed server row after the turn.
 */
test('runChat lets the GET status win over the SSE copy for the same card id', async () => {
  const settings = chatSettings()
  const sseA1 = { id: 'a1', kind: 'booking', status: 'pending', summary: 'SSE 草稿' }
  const getA1 = { id: 'a1', kind: 'booking', status: 'confirmed', summary: '服务端已确认', result: '已锁定场地' }
  const mock = chatFetch({
    chunks: [sseFrame('action', sseA1), sseFrame('done', true)],
    chat: { id: 'chat-1', actions: [getA1] },
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好', chatId: 'chat-1' },
  )
  assert.equal(result.actions.length, 1)
  assert.deepEqual(result.actions[0], getA1)
})

/**
 * 4) A failing or malformed GET must leave the SSE-folded result untouched.
 */
test('a failed reconciliation GET preserves the streamed result', async () => {
  const card = pendingBooking()
  const base = { ok: true, chatId: 'c1', actions: [card] }
  for (const payload of [null, [], 'nope', {}]) {
    const out = await reconcileChatActions({ async getChat() { return payload } }, 'c1', base, {})
    assert.strictEqual(out, base, `payload ${JSON.stringify(payload)}`)
  }
  const thrown = await reconcileChatActions(
    {
      async getChat() {
        throw new Error('boom')
      },
    },
    'c1',
    base,
    {},
  )
  assert.strictEqual(thrown, base)

  const settings = chatSettings()
  const mock = chatFetch({
    chunks: [sseFrame('action', card), sseFrame('done', true)],
    getBody: { detail: 'chat 暂时不可读' },
    getStatus: 500,
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好', chatId: 'chat-1' },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.actions, [card])
  assert.deepEqual(routes(mock), ['POST /api/chats/chat-1/send', 'GET /api/chats/chat-1'])
})

/**
 * 5) An aborted signal (caller cancellation) must skip the reconciliation GET
 * entirely — cancellation never triggers follow-up reads.
 */
test('an aborted signal skips the reconciliation GET', async () => {
  const card = pendingBooking()
  const base = { actions: [card] }
  let calls = 0
  const countingClient = {
    async getChat() {
      calls += 1
      return { actions: [] }
    },
  }
  const out = await reconcileChatActions(countingClient, 'c1', base, { signal: { aborted: true } })
  assert.equal(calls, 0)
  assert.strictEqual(out, base)
  await reconcileChatActions(countingClient, '', base, {})
  assert.equal(calls, 0, 'no chatId means nothing to reconcile')

  // Mid-turn cancellation: everything already in flight completes, but the
  // stream never issues the recovery GET.
  const settings = chatSettings()
  const controller = new AbortController()
  const mock = chatFetch({
    chunks: [sseFrame('action', card), sseFrame('done', true)],
    chat: { id: 'chat-1', actions: [pendingBooking({ id: 'bk-2' })] },
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    {
      settings,
      client,
      env: {},
      credentials: {
        resolve: async () => {
          controller.abort()
          return { value: COOKIE_VALUE }
        },
      },
    },
    { text: '你好', chatId: 'chat-1' },
    { signal: controller.signal },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.actions, [card], 'the streamed card survives; the GET-only card never appears')
  assert.deepEqual(routes(mock), ['POST /api/chats/chat-1/send'])
})

/**
 * 6) Credential values scrubbed from the reconciled cards, the failure message,
 * and every rendered/presentation surface.
 */
test('reconciled cards and errors never leak the session secret', async () => {
  const settings = chatSettings()
  const leaky = pendingBooking({
    summary: `教练联系方式 ${COOKIE_VALUE}`,
    result: `Bearer abcdef.123456789 回执 ${COOKIE_VALUE}`,
    schedule_check: { status: 'ok', message: `eit_session=${COOKIE_VALUE} 有效` },
    items: [`凭据 ${COOKIE_VALUE}`, { note: COOKIE_VALUE }],
    records_url: `https://nexus.test/records?token=${COOKIE_VALUE}`,
  })
  const mock = chatFetch({
    chunks: [sseFrame('delta', '答案'), sseFrame('done', true)],
    chat: { id: 'chat-1', actions: [leaky] },
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' })

  assert.equal(result.actions.length, 1)
  assert.equal(result.actions[0].summary, '教练联系方式 [redacted]')
  assert.match(result.actions[0].result, /\[redacted\]/)
  assert.equal(result.actions[0].schedule_check.message, '[redacted] 有效')
  assert.deepEqual(result.actions[0].items, ['凭据 [redacted]', { note: '[redacted]' }])

  for (const surface of [JSON.stringify(result), renderChat(result)[0].text, JSON.stringify(chatPresentationMeta({}, result))]) {
    assert.doesNotMatch(surface, new RegExp(COOKIE_VALUE))
  }

  // The failed-send path scrubs the secret echoed in the transport error too.
  const mock2 = chatFetch({
    sendError: new Error(`ECONNRESET ${COOKIE_VALUE}`),
    chat: { id: 'chat-1', actions: [] },
  })
  const result2 = await runChat(
    { settings, client: createNexusClient({ settings, fetchImpl: mock2.fetchImpl }), env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好', chatId: 'chat-1' },
  )
  assert.equal(result2.ok, false)
  assert.match(result2.error.message, /\[redacted\]/)
  assert.doesNotMatch(JSON.stringify(result2), new RegExp(COOKIE_VALUE))
})

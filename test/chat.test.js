import test from 'node:test'
import assert from 'node:assert/strict'

import { createNexusClient } from '../src/client.js'
import { buildToolDefinitions } from '../src/tools/index.js'
import {
  CHAT_TOOL_NAME,
  chatPresentationMeta,
  foldChatStream,
  mapActionCard,
  normalizeSessionCookie,
  renderChat,
  resolveSessionCookie,
  runChat,
  validateChatArguments,
} from '../src/tools/chat.js'
import { readSseEvents } from '../src/sse.js'
import { collect, jsonResponse, mockFetch, openStreamResponse, settingsFor, sseFrame, streamResponse } from './support.js'

const COOKIE_VALUE = 'cookie-value-for-tests'
const ENV_NAME = 'EIT_NEXUS_SESSION_COOKIE'

function chatSettings(overrides = {}) {
  return settingsFor({ enableChat: true, ...overrides })
}

/**
 * fetch stub for a chat turn: POST /api/chats returns an id, /send returns the
 * supplied chunks. Any other path is a test failure.
 */
function chatFetch(chunks, { chatId = 'chat-1', open = false } = {}) {
  return mockFetch((call) => {
    if (call.url.pathname === '/api/chats') return jsonResponse({ id: chatId, title: '新对话', updated: 0 })
    if (call.url.pathname === `/api/chats/${chatId}` && call.init.method === 'GET') {
      return jsonResponse({ id: chatId, title: '新对话', updated: 0, actions: [] })
    }
    if (call.url.pathname.endsWith('/send')) return open ? openStreamResponse(chunks) : streamResponse(chunks)
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
}

test('the chat tool is absent unless enableChat is true', () => {
  const settings = settingsFor()
  const client = createNexusClient({ settings, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl })
  const names = buildToolDefinitions({ settings, client }).map((tool) => tool.name)
  assert.deepEqual(names, [
    'eit_nexus_status',
    'eit_nexus_search',
    'eit_campus_venue_availability',
    'eit_campus_venue_slots',
    'eit_campus_booking_status',
    'eit_campus_booking_prepare',
  ])

  const enabled = chatSettings()
  const enabledNames = buildToolDefinitions({
    settings: enabled,
    client: createNexusClient({ settings: enabled, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl }),
  }).map((tool) => tool.name)
  assert.deepEqual(enabledNames, [
    'eit_nexus_status',
    'eit_nexus_search',
    'eit_campus_venue_availability',
    'eit_campus_venue_slots',
    'eit_campus_booking_status',
    'eit_campus_booking_prepare',
    CHAT_TOOL_NAME,
  ])
})

test('the chat tool omits isConcurrencySafe and has explicit object schemas', () => {
  const settings = chatSettings()
  const client = createNexusClient({ settings, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl })
  const chat = buildToolDefinitions({ settings, client }).find((tool) => tool.name === CHAT_TOOL_NAME)
  assert.equal(Object.hasOwn(chat, 'isConcurrencySafe'), false)
  assert.equal(chat.parameters.type, 'object')
  assert.equal(chat.parameters.additionalProperties, false)
  assert.deepEqual(chat.parameters.required, ['text'])
  assert.equal(chat.output.schema.type, 'object')
  assert.equal(chat.output.schema.properties.actions.type, 'array')
  assert.equal(chat.output.schema.properties.actions.items.additionalProperties, false)
  for (const field of ['turn_id', 'schedule_check', 'items', 'records_url', 'repeat']) {
    assert.ok(chat.output.schema.properties.actions.items.properties[field], field)
  }
  assert.equal(typeof chat.output.presentationMeta, 'function')
  assert.deepEqual(
    chat.output.presentationMeta(
      { text: '你好' },
      {
        chatId: 'c1',
        answer: '',
        actions: [
          { id: 'a1', kind: 'booking', status: 'pending', summary: '预约' },
          { id: 'p1', kind: 'print_job', status: 'pending', summary: '打印' },
        ],
      },
    ),
    { v: 1, chatId: 'c1', cards: [{ id: 'a1', kind: 'booking', status: 'pending', summary: '预约' }] },
  )
  assert.ok(chat.timeoutMs > settings.chatTimeoutMs)
})

test('a missing credential fails with a hint that names the environment variable', async () => {
  const settings = chatSettings()
  const client = createNexusClient({ settings, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl })
  await assert.rejects(runChat({ settings, client, env: {}, credentials: undefined }, { text: '你好' }), (error) => {
    assert.equal(error.code, 'missing_credential')
    assert.match(error.message, new RegExp(ENV_NAME))
    return true
  })
})

test('the credential store wins over the environment, and the cookie is never returned', async () => {
  const settings = chatSettings()
  const mock = chatFetch([sseFrame('delta', '答案'), sseFrame('done', true)])
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const seen = []
  const credentials = {
    resolve: async (name) => {
      seen.push(name)
      return { value: `${COOKIE_VALUE}-store` }
    },
  }
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: `${COOKIE_VALUE}-env` }, credentials },
    { text: '你好' },
  )
  assert.deepEqual(seen, [ENV_NAME])
  assert.equal(mock.calls[0].init.headers.cookie, `eit_session=${COOKIE_VALUE}-store`)
  assert.equal(result.ok, true)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(COOKIE_VALUE))
})

test('the environment variable is the fallback when the credential store has nothing', async () => {
  const settings = chatSettings()
  const mock = chatFetch([sseFrame('delta', '答案'), sseFrame('done', true)])
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const credentials = {
    resolve: async () => {
      throw new Error('no record')
    },
  }
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE }, credentials }, { text: '你好' })
  assert.equal(result.ok, true)
  assert.equal(mock.calls[0].init.headers.cookie, `eit_session=${COOKIE_VALUE}`)
})

test('a full turn creates a chat, streams chunked frames, and folds new_round', async () => {
  const settings = chatSettings()
  const chunks = [
    'data: {"type":"turn","value":{"id":"m1"}}\n\n',
    'data: {"type":"delta","val',
    'ue":"第一轮"}\n\ndata: {"type":"new_rou',
    'nd","value":null}\n\n',
    `data: {"type":"delta","value":"第二轮"}\n\n`,
    `data: {"type":"delta","value":"答案"}\n\n`,
    `data: {"type":"delta","value":"。"}\n\n`,
    `data: {"type":"action","value":{"id":"a1","kind":"booking","status":"pending","summary":"预约 羽毛球 18:00","turn_id":3,"schedule_check":{"status":"ok"}}}\n\n`,
    'data: {"type":"turn","value":{"id":"m2"}}\n\n',
    'data: {"type":"saved","value":{"usage":{"total_tokens":12}}}\n\n',
    'data: {"type":"done","value":true}\n\n',
  ]
  const mock = chatFetch(chunks)
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '  你好  ' })

  assert.equal(result.ok, true)
  assert.equal(result.chatId, 'chat-1')
  assert.equal(result.answer, '第二轮答案。')
  assert.equal(result.rounds, 1)
  assert.equal(result.completed, true)
  assert.equal(result.saved, true)
  assert.equal(result.truncated, false)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.actions, [
    {
      id: 'a1',
      kind: 'booking',
      status: 'pending',
      summary: '预约 羽毛球 18:00',
      turn_id: 3,
      schedule_check: { status: 'ok' },
    },
  ])
  assert.equal(Object.hasOwn(result, 'presentationMeta'), false)

  assert.equal(mock.calls.length, 3)
  assert.equal(mock.calls[0].init.method, 'POST')
  assert.equal(mock.calls[0].url.pathname, '/api/chats')
  assert.equal(mock.calls[0].init.headers.origin, settings.origin)
  assert.equal(mock.calls[1].url.pathname, '/api/chats/chat-1/send')
  assert.equal(mock.calls[1].init.headers.origin, settings.origin)
  assert.equal(mock.calls[1].init.headers['x-eit-client'], 'workspace')
  assert.equal(mock.calls[1].init.headers.cookie, `eit_session=${COOKIE_VALUE}`)
  assert.deepEqual(JSON.parse(mock.calls[1].init.body), { text: '你好', files: [] })
})

test('a supplied chatId skips chat creation and is URL-encoded on the send path', async () => {
  const settings = chatSettings()
  const mock = mockFetch(() => streamResponse([sseFrame('delta', 'ok'), sseFrame('done', true)]))
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好', chatId: 'chat-9' },
  )
  assert.equal(result.ok, true)
  assert.equal(mock.calls.length, 2)
  assert.equal(mock.calls[0].url.pathname, '/api/chats/chat-9/send')
  assert.equal(mock.calls[1].url.pathname, '/api/chats/chat-9')
  assert.equal(mock.calls[1].init.method, 'GET')
})

test('a generated credential adds a fresh path-bound campus authorization to send', async () => {
  const settings = chatSettings()
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  )
  const publicKey = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
  const campusEnvelope = 'fake-encrypted-campus-envelope'
  const record = JSON.stringify({ v: 1, cookie: COOKIE_VALUE, campusEnvelope })
  const mock = mockFetch((call) => {
    if (call.url.pathname === '/api/chats') return jsonResponse({ id: 'chat-1' })
    if (call.url.pathname === '/api/secure-input/challenge') {
      assert.equal(call.init.headers.cookie, `eit_session=${COOKIE_VALUE}`)
      assert.deepEqual(JSON.parse(call.init.body), {
        path: '/api/chats/chat-1/send', method: 'POST', purpose: 'grant',
      })
      return jsonResponse({ challenge: 'fake-challenge', public_key: publicKey })
    }
    if (call.url.pathname === '/api/chats/chat-1' && call.init.method === 'GET') {
      return jsonResponse({ id: 'chat-1', actions: [] })
    }
    if (call.url.pathname === '/api/chats/chat-1/send') {
      assert.match(call.init.headers.authorization, /^EITCampus1 [A-Za-z0-9+/=]+$/)
      assert.doesNotMatch(call.init.headers.authorization, new RegExp(campusEnvelope))
      return streamResponse([sseFrame('delta', '已授权'), sseFrame('done', true)])
    }
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({
    settings,
    client,
    env: {},
    credentials: { resolve: async () => ({ value: record }) },
  }, { text: '你好' })
  assert.equal(result.ok, true)
  assert.equal(result.answer, '已授权')
  assert.equal(mock.calls.length, 4)
  assert.doesNotMatch(JSON.stringify(result), /fake-encrypted-campus-envelope|cookie-value-for-tests/)
})

test('a service-returned chat id with reserved characters is encoded on the path', async () => {
  const settings = chatSettings()
  const mock = chatFetch([sseFrame('done', true)], { chatId: 'cre/ate 1' })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' })
  assert.equal(result.chatId, 'cre/ate 1')
  assert.equal(mock.calls[1].url.pathname, '/api/chats/cre%2Fate%201/send')
})

test('an error frame ends the turn immediately without waiting for done', async () => {
  const settings = chatSettings()
  const chunks = [
    sseFrame('delta', '部分答案'),
    sseFrame('error', '模型超时'),
    sseFrame('delta', '不应出现的答案'),
    sseFrame('done', true),
  ]
  const mock = chatFetch(chunks, { open: true })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await Promise.race([
    runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('reader did not stop on error')), 1500)),
  ])
  assert.equal(result.ok, false)
  assert.equal(result.completed, false)
  assert.equal(result.saved, false)
  assert.equal(result.error.code, 'chat_failed')
  assert.equal(result.error.message, '模型超时')
  assert.notEqual(result.answer, '不应出现的答案')
})

test('an error frame is redacted before it reaches the model', async () => {
  const settings = chatSettings()
  const mock = chatFetch([sseFrame('error', `会话失效 eit_session=${COOKIE_VALUE}`)], { open: true })
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await Promise.race([
    runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('reader did not stop on error')), 1500)),
  ])
  assert.equal(result.ok, false)
  assert.match(result.error.message, /\[redacted\]/)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(COOKIE_VALUE))
})

test('delta frames accumulate incrementally and new_round resets the accumulator', async () => {
  const events = readSseEvents(
    streamResponse([
      sseFrame('delta', '第一段'),
      sseFrame('delta', '第二段'),
      sseFrame('delta', '第三段'),
      sseFrame('new_round', null),
      sseFrame('delta', 'A'),
      sseFrame('delta', 'B'),
      sseFrame('delta', 'C'),
      sseFrame('done', true),
    ]).body,
  )
  const result = await foldChatStream(events, { chatId: 'c1' })
  assert.equal(result.answer, 'ABC')
  assert.equal(result.rounds, 1)
  assert.equal(result.completed, true)

  const singleRound = await foldChatStream(
    readSseEvents(
      streamResponse([sseFrame('delta', '一'), sseFrame('delta', '二'), sseFrame('delta', '三'), sseFrame('done', true)]).body,
    ),
    { chatId: 'c1' },
  )
  assert.equal(singleRound.answer, '一二三')
  assert.equal(singleRound.rounds, 0)
})

test('a non-standard error from the client is redacted before it is returned', async () => {
  const settings = chatSettings()
  const client = {
    async createChat() {
      throw new Error(`boom eit_session=${COOKIE_VALUE}`)
    },
  }
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' })
  assert.equal(result.ok, false)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(COOKIE_VALUE))
  assert.match(result.error.message, /\[redacted\]/)
})

test('a truncated stream without done is reported as incomplete', async () => {
  const settings = chatSettings()
  const mock = chatFetch([sseFrame('delta', '半句')])
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' })
  assert.equal(result.ok, false)
  assert.equal(result.completed, false)
  assert.equal(result.error.code, 'chat_incomplete')
})

test('a 401 from the send endpoint yields a sanitized failure with the chat id', async () => {
  const settings = chatSettings()
  const mock = mockFetch(() => jsonResponse({ detail: `eit_session=${COOKIE_VALUE} 已失效` }, { status: 401 }))
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好', chatId: 'chat-7' },
  )
  assert.equal(result.ok, false)
  assert.equal(result.chatId, 'chat-7')
  assert.equal(result.error.code, 'unauthorized')
  assert.doesNotMatch(JSON.stringify(result), new RegExp(COOKIE_VALUE))
})

test('an already-aborted signal cancels the turn before any request', async () => {
  const settings = chatSettings()
  const mock = mockFetch(() => jsonResponse({ id: 'chat-1' }))
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '你好' }, { signal: controller.signal }),
    (error) => {
      assert.equal(error.code, 'aborted')
      return true
    },
  )
  assert.equal(mock.calls.length, 0)
})

test('normalizeSessionCookie accepts the shapes a cookie can arrive in', () => {
  assert.equal(normalizeSessionCookie('abc123'), 'abc123')
  assert.equal(normalizeSessionCookie('eit_session=abc123; Path=/; HttpOnly'), 'abc123')
  assert.equal(normalizeSessionCookie('Cookie: eit_session=abc123'), 'abc123')
  assert.equal(normalizeSessionCookie('  "abc123"  '), 'abc123')
  assert.equal(normalizeSessionCookie(''), '')
  assert.equal(normalizeSessionCookie('has space'), '')
  assert.equal(normalizeSessionCookie(undefined), '')
})

test('resolveSessionCookie reports a broken credential service instead of inventing a value', async () => {
  await assert.rejects(
    resolveSessionCookie({
      credentials: {
        resolve: () => {
          throw new Error('boom')
        },
      },
      env: {},
      name: ENV_NAME,
    }),
    (error) => {
      assert.equal(error.code, 'credential_unavailable')
      assert.match(error.message, /凭据服务状态|重新保存/)
      return true
    },
  )
})

test('resolveSessionCookie rejects malformed copied values with an actionable error', async () => {
  await assert.rejects(
    resolveSessionCookie({ credentials: { resolve: async () => 'eit_session=中文值' }, env: {}, name: ENV_NAME }),
    (error) => {
      assert.equal(error.code, 'invalid_credential')
      assert.match(error.message, /原始 Value/)
      return true
    },
  )
  assert.equal(normalizeSessionCookie('中文值'), '')
})

test('chat argument validation enforces lengths and safe chat ids', () => {
  assert.throws(() => validateChatArguments({ text: '   ' }), /1 到 48000/)
  assert.throws(() => validateChatArguments({ text: 'x'.repeat(48001) }), /1 到 48000/)
  for (const bad of ['..', 'a/b', '-abc', 'a b', 'x'.repeat(129)]) {
    assert.throws(() => validateChatArguments({ text: 'x', chatId: bad }), /chatId/, bad)
  }
  assert.deepEqual(validateChatArguments({ text: ' hi ', chatId: ' abc-1 ' }), { text: 'hi', chatId: 'abc-1', day: '' })
  assert.deepEqual(validateChatArguments({ text: '查课', day: '2026-12-07' }), { text: '查课', chatId: '', day: '2026-12-07' })
  assert.throws(() => validateChatArguments({ text: '查课', day: '2026-02-30' }), /day/)
})

test('foldChatStream ignores repeated turn frames and non-JSON data', async () => {
  const events = readSseEvents(
    streamResponse([': ping\n\n', sseFrame('turn', { id: 'a' }), sseFrame('turn', { id: 'b' }), sseFrame('delta', 'X'), sseFrame('done', true)]).body,
  )
  const result = await foldChatStream(events, { chatId: 'c1' })
  assert.equal(result.ok, true)
  assert.equal(result.answer, 'X')
  assert.equal(result.completed, true)
})

test('mapActionCard passes booking fields through, bounded and redacted', () => {
  const marker = 'cookie-value-for-tests'
  const card = mapActionCard(
    {
      id: 'a1',
      kind: 'booking',
      status: 'done',
      summary: `预约 A1 场地 ${marker}`,
      result: '已提交，等待校方回执',
      expires: 1765000000,
      turn_id: 42,
      schedule_check: {
        status: 'conflict',
        message: '与课表 15:30 的实验课重叠',
        source: 'https://eis.example/schedule',
      },
      items: [{ label: '场地', value: 'A1' }, '备用', 3, true, { nested: { deep: 1 } }],
      records_url: 'https://nexus.example/records/1',
      repeat: true,
      unexpected: 'dropped',
    },
    [marker],
  )
  assert.deepEqual(card, {
    id: 'a1',
    kind: 'booking',
    status: 'done',
    summary: '预约 A1 场地 [redacted]',
    result: '已提交，等待校方回执',
    expires: 1765000000,
    turn_id: 42,
    schedule_check: {
      status: 'conflict',
      message: '与课表 15:30 的实验课重叠',
      source: 'https://eis.example/schedule',
    },
    items: [{ label: '场地', value: 'A1' }, '备用', 3, true],
    records_url: 'https://nexus.example/records/1',
    repeat: true,
  })
  assert.equal(Object.hasOwn(card, 'unexpected'), false)
})

test('mapActionCard preserves multiline booking summaries and receipts', () => {
  const card = mapActionCard({
    id: 'a1', kind: 'booking', status: 'pending',
    summary: '羽毛球馆 A1\n2099-01-01 18:00-19:00',
    result: '第一行回执\n第二行回执',
  })
  assert.equal(card.summary, '羽毛球馆 A1\n2099-01-01 18:00-19:00')
  assert.equal(card.result, '第一行回执\n第二行回执')
})

test('mapActionCard bounds text and items and drops unsafe or empty extras', () => {
  const card = mapActionCard({
    summary: 'x'.repeat(500),
    items: Array.from({ length: 25 }, (_, index) => `i${index}`),
    records_url: 'javascript:alert(1)',
    repeat: false,
    schedule_check: { status: '', message: '' },
  })
  assert.equal(card.summary.length, 300)
  assert.equal(card.items.length, 20)
  assert.equal(card.items[0], 'i0')
  for (const field of ['records_url', 'repeat', 'schedule_check']) {
    assert.equal(Object.hasOwn(card, field), false, field)
  }
})

test('chatPresentationMeta keeps at most ten booking cards and stays presentation-only', () => {
  const booking = (n) => ({
    id: `a${n}`,
    kind: 'booking',
    status: 'pending',
    summary: `预约 ${n}`,
    turn_id: n,
    schedule_check: { status: 'clear', message: '已核对课表' },
  })
  const actions = [
    booking(1),
    { id: 'p1', kind: 'print_job', status: 'pending', summary: '打印' },
    ...Array.from({ length: 12 }, (_, index) => booking(index + 2)),
  ]
  const meta = chatPresentationMeta({ text: '你好' }, { chatId: 'c1', answer: '', actions })
  assert.equal(meta.v, 1)
  assert.equal(meta.chatId, 'c1')
  assert.equal(meta.cards.length, 10)
  assert.ok(meta.cards.every((card) => card.kind === 'booking'))
  assert.deepEqual(meta.cards[0], {
    id: 'a1',
    kind: 'booking',
    status: 'pending',
    summary: '预约 1',
    turn_id: 1,
    schedule_check: { status: 'clear', message: '已核对课表' },
  })

  const empty = chatPresentationMeta(undefined, undefined)
  assert.deepEqual(empty, { v: 1, chatId: '', cards: [] })
  const fromArgs = chatPresentationMeta({ chatId: 'c2' }, { actions: [] })
  assert.deepEqual(fromArgs, { v: 1, chatId: 'c2', cards: [] })
})

test('chat render surfaces the answer, the card warning, and failures', async () => {
  const ok = renderChat({
    ok: true,
    chatId: 'c1',
    answer: '答案是 42',
    completed: true,
    saved: true,
    rounds: 0,
    truncated: false,
    actions: [
      {
        id: 'a1',
        kind: 'booking',
        status: 'pending',
        summary: '预约',
        result: '等待本人在站点确认',
        expires: 1765000000,
        schedule_check: { status: 'clear', message: '已核对课表' },
      },
    ],
    error: null,
  })
  assert.equal(ok[0].type, 'text')
  assert.match(ok[0].text, /答案是 42/)
  assert.match(ok[0].text, /确认/)
  assert.match(ok[0].text, /不可信/)
  assert.match(ok[0].text, /DSH 预约卡片/)
  assert.match(ok[0].text, /不会自动确认/)
  assert.match(ok[0].text, /结果：等待本人在站点确认/)
  assert.match(ok[0].text, /课表核对：clear · 已核对课表/)
  assert.match(ok[0].text, /expires: 1765000000/)

  const failed = renderChat({
    ok: false,
    chatId: 'c1',
    answer: '',
    completed: false,
    saved: false,
    rounds: 0,
    truncated: false,
    actions: [],
    error: { code: 'chat_failed', message: '模型超时' },
  })
  assert.match(failed[0].text, /未完成/)
  assert.match(failed[0].text, /模型超时/)
})

test('chat render only reports non-booking actions and never offers confirmation', () => {
  const rendered = renderChat({
    ok: true,
    chatId: 'c1',
    answer: '已生成打印卡',
    completed: true,
    saved: false,
    rounds: 0,
    truncated: false,
    actions: [{ id: 'p1', kind: 'print_job', status: 'pending', summary: '打印 2 页' }],
    error: null,
  })
  const text = rendered[0].text
  assert.match(text, /其他动作仅报告/)
  assert.match(text, /请在 EIT Nexus 站点上由本人确认/)
  assert.doesNotMatch(text, /DSH 预约卡片/)
  assert.doesNotMatch(text, /自动确认/)
})

test('the SSE reader tolerates CRLF frames and a trailing frame without a blank line', async () => {
  const events = await collect(
    readSseEvents(
      streamResponse(['data: {"a":1}\r\n\r\n', 'data: {"b"', ':2}\r\n\r\n', 'data: {"c":3}']).body,
    ),
  )
  assert.deepEqual(events.map((event) => event.data), ['{"a":1}', '{"b":2}', '{"c":3}'])
})

test('the SSE reader keeps a CR that ends one chunk and pairs it with the next LF', async () => {
  const chunks = ['data: {"a":1}\r', '\n\r', '\ndata: {"b":2}\r', '\n\r', '\ndata: {"c":3}\r\n']
  const events = await collect(readSseEvents(streamResponse(chunks).body))
  assert.deepEqual(events.map((event) => event.data), ['{"a":1}', '{"b":2}', '{"c":3}'])
  // One frame per blank-line terminator: the split CR/LF pairs must not produce
  // empty extra frames or merge two frames into one.
  assert.equal(events.length, 3)

  const loneCr = await collect(readSseEvents(streamResponse(['data: {"x":1}\r\rdata: {"y":2}\r\r']).body))
  assert.deepEqual(loneCr.map((event) => event.data), ['{"x":1}', '{"y":2}'])
})

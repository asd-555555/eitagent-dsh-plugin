import test from 'node:test'
import assert from 'node:assert/strict'

import { createNexusClient } from '../src/client.js'
import { buildToolDefinitions } from '../src/tools/index.js'
import {
  CHAT_TOOL_NAME,
  foldChatStream,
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
    if (call.url.pathname.endsWith('/send')) return open ? openStreamResponse(chunks) : streamResponse(chunks)
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
}

test('the chat tool is absent unless enableChat is true', () => {
  const settings = settingsFor()
  const client = createNexusClient({ settings, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl })
  const names = buildToolDefinitions({ settings, client }).map((tool) => tool.name)
  assert.deepEqual(names, ['eit_nexus_status', 'eit_nexus_search'])

  const enabled = chatSettings()
  const enabledNames = buildToolDefinitions({
    settings: enabled,
    client: createNexusClient({ settings: enabled, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl }),
  }).map((tool) => tool.name)
  assert.deepEqual(enabledNames, ['eit_nexus_status', 'eit_nexus_search', CHAT_TOOL_NAME])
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
    { id: 'a1', kind: 'booking', status: 'pending', summary: '预约 羽毛球 18:00' },
  ])

  assert.equal(mock.calls.length, 2)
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
  assert.equal(mock.calls.length, 1)
  assert.equal(mock.calls[0].url.pathname, '/api/chats/chat-9/send')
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

test('resolveSessionCookie never invents a value from a broken store', async () => {
  const value = await resolveSessionCookie({
    credentials: {
      resolve: () => {
        throw new Error('boom')
      },
    },
    env: {},
    name: ENV_NAME,
  })
  assert.equal(value, '')
})

test('chat argument validation enforces lengths and safe chat ids', () => {
  assert.throws(() => validateChatArguments({ text: '   ' }), /1 到 48000/)
  assert.throws(() => validateChatArguments({ text: 'x'.repeat(48001) }), /1 到 48000/)
  for (const bad of ['..', 'a/b', '-abc', 'a b', 'x'.repeat(129)]) {
    assert.throws(() => validateChatArguments({ text: 'x', chatId: bad }), /chatId/, bad)
  }
  assert.deepEqual(validateChatArguments({ text: ' hi ', chatId: ' abc-1 ' }), { text: 'hi', chatId: 'abc-1' })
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
      },
    ],
    error: null,
  })
  assert.equal(ok[0].type, 'text')
  assert.match(ok[0].text, /答案是 42/)
  assert.match(ok[0].text, /确认/)
  assert.match(ok[0].text, /不可信/)
  assert.match(ok[0].text, /结果：等待本人在站点确认/)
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

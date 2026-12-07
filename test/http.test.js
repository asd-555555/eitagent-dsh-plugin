import test from 'node:test'
import assert from 'node:assert/strict'

import { buildUrl, createRequester, linkAbort, readBounded } from '../src/http.js'
import { createNexusClient } from '../src/client.js'
import { hangingFetch, jsonResponse, mockFetch, settingsFor, streamResponse } from './support.js'

test('buildUrl joins a base path and skips empty query values', () => {
  assert.equal(
    buildUrl('https://nexus.test/nexus', '/api/searcher/search', { q: '图书', kind: 'all', limit: 10, empty: '', missing: undefined }).href,
    'https://nexus.test/nexus/api/searcher/search?q=%E5%9B%BE%E4%B9%A6&kind=all&limit=10',
  )
  assert.equal(buildUrl('https://nexus.test', 'api/bootstrap').href, 'https://nexus.test/api/bootstrap')
})

test('requests carry X-EIT-Client, and non-GET requests also carry the same-origin Origin', async () => {
  const { fetchImpl, calls } = mockFetch(() => jsonResponse({ ok: true }))
  const client = createNexusClient({ settings: settingsFor(), fetchImpl })

  await client.indexStatus()
  assert.equal(calls[0].init.headers['x-eit-client'], 'workspace')
  assert.equal(calls[0].init.headers.origin, undefined)

  await client.createChat()
  assert.equal(calls[1].init.method, 'POST')
  assert.equal(calls[1].init.headers.origin, 'https://nexus.test')
  assert.equal(calls[1].init.headers['x-eit-client'], 'workspace')
  assert.equal(calls[1].init.headers['content-type'], 'application/json')
})

test('sendTurn POSTs text/files and URL-encodes the chat id', async () => {
  const { fetchImpl, calls } = mockFetch(() => streamResponse(['data: {"type":"done","value":true}\n\n']))
  const client = createNexusClient({ settings: settingsFor(), fetchImpl })
  const stream = await client.sendTurn('cre/ate 1', { text: '你好' })
  assert.equal(calls[0].url.pathname, '/api/chats/cre%2Fate%201/send')
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: '你好', files: [] })
  assert.equal(calls[0].init.headers.accept, 'text/event-stream')
  assert.equal(calls[0].init.headers.origin, 'https://nexus.test')
  stream.dispose()
})

test('getChat GETs an encoded chat path without a body', async () => {
  const { fetchImpl, calls } = mockFetch(() => jsonResponse({ id: 'cre/ate 1', actions: [] }))
  const client = createNexusClient({ settings: settingsFor(), fetchImpl })
  const chat = await client.getChat('cre/ate 1')
  assert.equal(chat.id, 'cre/ate 1')
  assert.equal(calls[0].url.pathname, '/api/chats/cre%2Fate%201')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.body, undefined)
  assert.equal(calls[0].init.headers.origin, undefined)
  assert.equal(calls[0].init.headers['x-eit-client'], 'workspace')
})

test('confirm, cancel, and receipt check POST an encoded action path with no body', async () => {
  const { fetchImpl, calls } = mockFetch(() => jsonResponse({ status: 'done' }))
  const client = createNexusClient({ settings: settingsFor(), fetchImpl })
  await client.confirmAction('ac/tion 1')
  await client.cancelAction('ac/tion 2')
  await client.checkReceipt('ac/tion 3')
  assert.deepEqual(
    calls.map((call) => call.url.pathname),
    [
      '/api/actions/ac%2Ftion%201/confirm',
      '/api/actions/ac%2Ftion%202/cancel',
      '/api/actions/ac%2Ftion%203/receipt/check',
    ],
  )
  for (const call of calls) {
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.body, undefined)
    assert.equal(call.init.headers['content-type'], undefined)
    assert.equal(call.init.headers.origin, 'https://nexus.test')
  }
})

test('previewCancellation sends a body only when an order number is non-empty', async () => {
  const { fetchImpl, calls } = mockFetch(() => jsonResponse({ action: null }))
  const client = createNexusClient({ settings: settingsFor(), fetchImpl })
  await client.previewCancellation('ac/tion 1')
  await client.previewCancellation('ac/tion 2', '')
  await client.previewCancellation('ac/tion 3', ' ord-9 ')
  await client.previewCancellation('ac/tion 4', { timeoutMs: 5000 })
  assert.deepEqual(
    calls.map((call) => call.url.pathname),
    [
      '/api/actions/ac%2Ftion%201/cancellation/preview',
      '/api/actions/ac%2Ftion%202/cancellation/preview',
      '/api/actions/ac%2Ftion%203/cancellation/preview',
      '/api/actions/ac%2Ftion%204/cancellation/preview',
    ],
  )
  assert.equal(calls[0].init.body, undefined)
  assert.equal(calls[0].init.headers['content-type'], undefined)
  assert.equal(calls[1].init.body, undefined)
  assert.deepEqual(JSON.parse(calls[2].init.body), { order_number: 'ord-9' })
  assert.equal(calls[2].init.headers['content-type'], 'application/json')
  assert.equal(calls[3].init.body, undefined)
  for (const call of calls) assert.equal(call.init.method, 'POST')
})

test('JSON bodies are parsed, and a non-2xx response becomes a bounded, redacted error', async () => {
  const cookieValue = 'cookie-value-123456'
  const { fetchImpl } = mockFetch(() =>
    jsonResponse({ detail: `cookie eit_session=${cookieValue} rejected by upstream with a very long explanation` }, { status: 502 }),
  )
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  await assert.rejects(requester.json('/api/x', { secrets: [cookieValue] }), (error) => {
    assert.equal(error.code, 'service_unavailable')
    assert.equal(error.status, 502)
    assert.match(error.message, /HTTP 502/)
    assert.doesNotMatch(error.message, new RegExp(cookieValue))
    assert.ok(error.message.length <= 320)
    return true
  })
})

test('401 and 429 map onto distinct codes', async () => {
  const unauthorized = createRequester({
    settings: settingsFor(),
    fetchImpl: mockFetch(() => jsonResponse({ detail: '登录已失效' }, { status: 401 })).fetchImpl,
  })
  await assert.rejects(unauthorized.json('/api/x'), (error) => {
    assert.equal(error.code, 'unauthorized')
    assert.match(error.message, /会话凭据/)
    return true
  })
  const limited = createRequester({
    settings: settingsFor(),
    fetchImpl: mockFetch(() => jsonResponse({ detail: 'too many' }, { status: 429 })).fetchImpl,
  })
  await assert.rejects(limited.json('/api/x'), (error) => {
    assert.equal(error.code, 'rate_limited')
    return true
  })
})

test('502, 503 and 504 map onto service_unavailable', async () => {
  for (const status of [502, 503, 504]) {
    const requester = createRequester({
      settings: settingsFor(),
      fetchImpl: mockFetch(() => jsonResponse({ detail: 'upstream down' }, { status })).fetchImpl,
    })
    await assert.rejects(requester.json('/api/x'), (error) => {
      assert.equal(error.code, 'service_unavailable', String(status))
      assert.equal(error.status, status)
      assert.match(error.message, /服务端未就绪或暂时不可用，请稍后重试/)
      return true
    })
  }
})

test('a body over the byte cap fails instead of being buffered', async () => {
  const { fetchImpl } = mockFetch(() => jsonResponse({ data: 'x'.repeat(4096) }))
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  await assert.rejects(requester.json('/api/x', { maxBytes: 128 }), (error) => {
    assert.equal(error.code, 'response_too_large')
    return true
  })
})

test('readBounded works on a plain response body', async () => {
  const text = await readBounded(new Response('hello'), 16)
  assert.equal(text, 'hello')
  await assert.rejects(readBounded(new Response('x'.repeat(32)), 8), /超过/)
})

test('invalid JSON is reported as invalid_response', async () => {
  const { fetchImpl } = mockFetch(() => new Response('<html>not json</html>', { status: 200 }))
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  await assert.rejects(requester.json('/api/x'), (error) => {
    assert.equal(error.code, 'invalid_response')
    return true
  })
})

test('the caller AbortSignal is forwarded into fetch and surfaces as aborted', async () => {
  const { fetchImpl, calls } = hangingFetch()
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  const controller = new AbortController()
  const pending = requester.json('/api/x', { signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(calls[0].init.signal.aborted, false)
  controller.abort()
  assert.equal(calls[0].init.signal.aborted, true)
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
})

test('a pre-aborted signal reaches fetch as an already-aborted signal', async () => {
  const { fetchImpl, calls } = mockFetch((call) => {
    if (call.init.signal.aborted) {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
    return jsonResponse({ ok: true })
  })
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(requester.json('/api/x', { signal: controller.signal }), (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.signal.aborted, true)
})

test('the timeout aborts the request and is reported as timeout', async () => {
  const { fetchImpl } = hangingFetch()
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  await assert.rejects(requester.json('/api/x', { timeoutMs: 5 }), (error) => {
    assert.equal(error.code, 'timeout')
    assert.match(error.message, /5 毫秒/)
    return true
  })
})

test('network failures are bounded and redacted', async () => {
  const cookieValue = 'abcdef-cookie-value'
  const { fetchImpl } = mockFetch(() => {
    throw new Error(`connect ECONNREFUSED with cookie ${cookieValue} ${'z'.repeat(500)}`)
  })
  const requester = createRequester({ settings: settingsFor(), fetchImpl })
  await assert.rejects(requester.json('/api/x', { secrets: [cookieValue] }), (error) => {
    assert.equal(error.code, 'network')
    assert.doesNotMatch(error.message, new RegExp(cookieValue))
    assert.ok(error.message.length <= 300)
    return true
  })
})

test('network errors retain only a whitelisted underlying diagnostic code', async () => {
  const cause = Object.assign(new Error('invalid header'), { code: 'ERR_INVALID_CHAR' })
  const requester = createRequester({
    settings: settingsFor(),
    fetchImpl: mockFetch(() => { throw Object.assign(new Error('fetch failed'), { cause }) }).fetchImpl,
  })
  await assert.rejects(requester.json('/api/x'), (error) => {
    assert.match(error.message, /ERR_INVALID_CHAR/)
    assert.doesNotMatch(error.message, /invalid header/)
    return true
  })
})

test('linkAbort unrefs its timer and disposes cleanly', () => {
  const link = linkAbort(undefined, 60000)
  assert.equal(link.signal.aborted, false)
  link.dispose()
  const controller = new AbortController()
  const linked = linkAbort(controller.signal, 60000)
  controller.abort()
  assert.equal(linked.signal.aborted, true)
  linked.dispose()
})

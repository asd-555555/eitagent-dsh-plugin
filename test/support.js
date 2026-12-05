/** Shared test fixtures. Nothing here performs network I/O. */
import { normalizeConfig } from '../src/config.js'

export const TEST_BASE = 'https://nexus.test'

/** Build real normalized settings so tests exercise the same shape as `apply`. */
export function settingsFor(overrides = {}) {
  return normalizeConfig({ baseUrl: TEST_BASE, ...overrides })
}

/** A JSON Response, string or object body. */
export function jsonResponse(body, init = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return new Response(text, {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  })
}

/**
 * A Response whose body is delivered chunk by chunk, so tests can split SSE
 * frames at arbitrary byte boundaries.
 */
export function streamResponse(chunks, init = {}) {
  const encoder = new TextEncoder()
  const list = Array.isArray(chunks) ? chunks : [chunks]
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of list) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/** One SSE frame in the exact wire format the Nexus service emits. */
export function sseFrame(type, value) {
  return `data: ${JSON.stringify({ type, value })}\n\n`
}

/**
 * An event-stream Response that emits the given chunks and then stays open, so
 * a test can prove the reader stops on its own instead of waiting for close.
 */
export function openStreamResponse(chunks) {
  const encoder = new TextEncoder()
  const list = Array.isArray(chunks) ? chunks : [chunks]
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of list) controller.enqueue(encoder.encode(chunk))
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/**
 * fetch stub. `handler(call, index)` returns a Response (or throws).
 * Every call is recorded as `{url, init}`; `url` is the URL instance.
 */
export function mockFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const call = { url, init }
    calls.push(call)
    return handler(call, calls.length - 1)
  }
  return { fetchImpl, calls }
}

/** A chat id response plus the SSE stream a send would produce. */
export function chatHandler({ chatId = 'chat-1', chunks = [], createStatus = 200, sendStatus = 200 } = {}) {
  return mockFetch((call) => {
    if (call.url.pathname === '/api/chats') {
      if (createStatus !== 200) return jsonResponse({ detail: '来源无效' }, { status: createStatus })
      return jsonResponse({ id: chatId, title: '新对话', updated: 0 })
    }
    if (call.url.pathname.endsWith('/send')) {
      if (sendStatus !== 200) return jsonResponse({ detail: '需要登录' }, { status: sendStatus })
      return streamResponse(chunks)
    }
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
}

/** A fetch stub that never settles on its own but honours the abort signal. */
export function hangingFetch() {
  const calls = []
  const fetchImpl = (url, init) => {
    calls.push({ url, init })
    return new Promise((_, reject) => {
      if (init?.signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      init?.signal?.addEventListener(
        'abort',
        () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        },
        { once: true },
      )
    })
  }
  return { fetchImpl, calls }
}

/** Collect an async iterable into an array (used for SSE reader tests). */
export async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

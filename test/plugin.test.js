import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, inject } from '../index.js'
import { mockFetch, jsonResponse, settingsFor, sseFrame, streamResponse } from './support.js'

/** Fake Cordis context that records tool registrations and disposers. */
function createContext({ withEffect = false } = {}) {
  const registered = []
  const disposers = []
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index !== -1) registered.splice(index, 1)
        }
      },
    },
    credentials: undefined,
    get(name) {
      return name === 'credentials' ? this.credentials : undefined
    },
  }
  if (withEffect) {
    ctx.effect = (run) => {
      const dispose = run()
      disposers.push(dispose)
      return dispose
    }
  }
  return { ctx, registered, disposers }
}

/** Run `fn` with globalThis.fetch replaced, restoring it afterwards. */
async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

test('the plugin injects tools and registers the two public tools by default', () => {
  assert.deepEqual(inject, ['tools'])
  const { ctx, registered } = createContext()
  const dispose = apply(ctx, {})
  assert.deepEqual(
    registered.map((tool) => tool.name),
    ['eit_nexus_status', 'eit_nexus_search'],
  )
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(registered.length, 0)
})

test('enableChat adds the chat tool only', () => {
  const { ctx, registered } = createContext()
  apply(ctx, { enableChat: true })
  assert.deepEqual(
    registered.map((tool) => tool.name),
    ['eit_nexus_status', 'eit_nexus_search', 'eit_nexus_chat'],
  )
})

test('the patch defaults are what apply sees when config is omitted', () => {
  const { ctx, registered } = createContext()
  apply(ctx, undefined)
  assert.equal(registered.length, 2)
})

test('an invalid config throws before anything is registered', () => {
  for (const bad of [
    { baseUrl: 'http://nexus.ratemyeit.uk' },
    { timeoutMs: 0 },
    { enableChat: 'yes' },
    { sessionCookie: 'eit_session=abc' },
  ]) {
    const { ctx, registered } = createContext()
    assert.throws(() => apply(ctx, bad), undefined, JSON.stringify(bad))
    assert.equal(registered.length, 0)
  }
})

test('a context without the tools service is rejected', () => {
  assert.throws(() => apply({}, {}), /tools/)
  assert.throws(() => apply(undefined, {}), /tools/)
})

test('ctx.effect owns registration and cleanup when available', () => {
  const { ctx, registered, disposers } = createContext({ withEffect: true })
  const returned = apply(ctx, {})
  assert.equal(returned, undefined)
  assert.equal(registered.length, 2)
  assert.equal(disposers.length, 1)
  disposers[0]()
  assert.equal(registered.length, 0)
})

test('every registered tool has an explicit object schema, text render, and timeout', () => {
  const { ctx, registered } = createContext()
  apply(ctx, { enableChat: true })
  assert.equal(registered.length, 3)
  for (const tool of registered) {
    assert.equal(typeof tool.name, 'string', tool.name)
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object', tool.name)
    assert.equal(tool.output.schema.type, 'object', tool.name)
    assert.equal(typeof tool.output.render, 'function', tool.name)
    assert.equal(typeof tool.execute, 'function', tool.name)
    assert.equal(typeof tool.timeoutMs, 'number', tool.name)
    assert.ok(tool.timeoutMs > 0, tool.name)
    if (Object.hasOwn(tool, 'isConcurrencySafe')) {
      assert.equal(typeof tool.isConcurrencySafe, 'function', tool.name)
      assert.equal(typeof tool.isConcurrencySafe(), 'boolean', tool.name)
    }
  }
  const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
  assert.equal(byName.eit_nexus_status.isConcurrencySafe(), true)
  assert.equal(byName.eit_nexus_search.isConcurrencySafe(), true)
  assert.equal(Object.hasOwn(byName.eit_nexus_chat, 'isConcurrencySafe'), false)
})

/** Keys the local dsh-tools raw JSON Schema subset accepts. */
const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'examples',
  'readOnly',
  'writeOnly',
  'deprecated',
  '$comment',
])

function collectUnsupported(node, path, problems) {
  if (Array.isArray(node)) {
    node.forEach((child, index) => collectUnsupported(child, `${path}[${index}]`, problems))
    return
  }
  if (typeof node !== 'object' || node === null) return
  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) problems.push(`${path}.${key}`)
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      for (const [name, child] of Object.entries(value)) collectUnsupported(child, `${path}.properties.${name}`, problems)
    } else if (key === 'items' || key === 'oneOf' || key === 'additionalProperties') {
      collectUnsupported(value, `${path}.${key}`, problems)
    }
  }
}

test('every tool schema uses only the supported raw JSON Schema subset', () => {
  const { ctx, registered } = createContext()
  apply(ctx, { enableChat: true })
  assert.equal(registered.length, 3)
  for (const tool of registered) {
    const problems = []
    collectUnsupported(tool.parameters, `${tool.name}.parameters`, problems)
    collectUnsupported(tool.output.schema, `${tool.name}.output`, problems)
    assert.deepEqual(problems, [], tool.name)
    assert.equal(tool.parameters.type, 'object', tool.name)
    assert.equal(tool.output.schema.type, 'object', tool.name)
  }
})

test('apply wires global fetch and forwards exec.signal into the request', async () => {
  const { fetchImpl } = mockFetch(() => jsonResponse({ status: 'ok', total: 0, results: [], notices: [], next_offset: null }))
  await withFetch(fetchImpl, async () => {
    const { ctx, registered } = createContext()
    apply(ctx, { baseUrl: 'https://nexus.test' })
    const search = registered.find((tool) => tool.name === 'eit_nexus_search')
    const value = await search.execute({ query: '图书馆' }, { signal: new AbortController().signal })
    assert.equal(value.ok, true)
    const rendered = search.output.render({ query: '图书馆' }, value)
    assert.equal(rendered[0].type, 'text')

    const controller = new AbortController()
    controller.abort()
    await assert.rejects(search.execute({ query: 'x' }, { signal: controller.signal }), (error) => {
      assert.equal(error.code, 'aborted')
      return true
    })
  })
})

test('apply resolves optional credentials through ctx.get for the chat tool', async () => {
  const { fetchImpl, calls } = mockFetch((call) => {
    if (call.url.pathname === '/api/chats') return jsonResponse({ id: 'chat-1' })
    return streamResponse([sseFrame('delta', '答案'), sseFrame('done', true)])
  })
  await withFetch(fetchImpl, async () => {
    const { ctx, registered } = createContext()
    ctx.credentials = { resolve: async () => ({ value: 'from-credential-store' }) }
    apply(ctx, { baseUrl: 'https://nexus.test', enableChat: true })
    const chat = registered.find((tool) => tool.name === 'eit_nexus_chat')
    const value = await chat.execute({ text: '你好' }, {})
    assert.equal(value.ok, true)
    assert.equal(value.answer, '答案')
    assert.equal(calls[0].init.headers.cookie, 'eit_session=from-credential-store')
    const rendered = chat.output.render({ text: '你好' }, value)
    assert.equal(rendered[0].type, 'text')
  })
})

test('a chat without a credential fails without touching the network', async () => {
  const { fetchImpl, calls } = mockFetch(() => jsonResponse({}))
  await withFetch(fetchImpl, async () => {
    const previous = process.env.EIT_NEXUS_SESSION_COOKIE
    delete process.env.EIT_NEXUS_SESSION_COOKIE
    try {
      const { ctx, registered } = createContext()
      apply(ctx, { baseUrl: 'https://nexus.test', enableChat: true })
      const chat = registered.find((tool) => tool.name === 'eit_nexus_chat')
      await assert.rejects(chat.execute({ text: '你好' }, {}), (error) => {
        assert.equal(error.code, 'missing_credential')
        return true
      })
      assert.equal(calls.length, 0)
    } finally {
      if (previous !== undefined) process.env.EIT_NEXUS_SESSION_COOKIE = previous
    }
  })
})

test('the registry stays usable with a non-default base URL', async () => {
  const { fetchImpl, calls } = mockFetch((call) => {
    if (call.url.pathname === '/api/bootstrap') return jsonResponse({ model: 'm' })
    return jsonResponse({ state: 'running' })
  })
  await withFetch(fetchImpl, async () => {
    const { ctx, registered } = createContext()
    apply(ctx, { baseUrl: 'https://example.org/nexus', timeoutMs: 9000 })
    const status = registered.find((tool) => tool.name === 'eit_nexus_status')
    const value = await status.execute({}, {})
    assert.equal(value.ok, true)
    assert.equal(calls[0].url.href, 'https://example.org/nexus/api/bootstrap')
    assert.equal(calls[1].url.href, 'https://example.org/nexus/api/searcher/index-status')
  })
})

test('settingsFor helper matches what apply validates', () => {
  const settings = settingsFor({ enableChat: true })
  assert.equal(settings.enableChat, true)
  assert.equal(settings.origin, 'https://nexus.test')
})

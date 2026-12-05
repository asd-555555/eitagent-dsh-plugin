import test from 'node:test'
import assert from 'node:assert/strict'

import { createNexusClient } from '../src/client.js'
import { buildToolDefinitions } from '../src/tools/index.js'
import {
  SEARCH_KINDS,
  mapSearchResponse,
  renderSearch,
  runSearch,
  validateSearchArguments,
} from '../src/tools/search.js'
import { jsonResponse, mockFetch, settingsFor } from './support.js'

const LONG_SNIPPET = '摘'.repeat(900)

function searchPayload(overrides = {}) {
  return {
    status: 'ok',
    query: '图书馆',
    kind: 'all',
    total: 120,
    offset: 0,
    next_offset: 10,
    notices: ['馆方索引部分可用'],
    results: [
      {
        rank: 1,
        kind: 'library',
        title: '图书馆借阅规则',
        snippet: LONG_SNIPPET,
        url: 'https://www.eitech.edu.cn/library/rules',
        site: 'eitech.edu.cn',
        checked_at: '2026-12-01',
        resource_type: 'books',
        evidence: ['证据一', '证据二', '证据三', '证据四'],
        score: 1.7,
        visibility: 'public',
        document_path: '/srv/index/secret.json',
        internal_path: '/srv/private',
        cookie: 'eit_session=leaked-cookie-value',
      },
    ],
    ...overrides,
  }
}

function clientWith(handler) {
  const mock = mockFetch(handler)
  const settings = settingsFor()
  return { settings, client: createNexusClient({ settings, fetchImpl: mock.fetchImpl }), mock }
}

test('search maps the response onto a bounded, safe result set', async () => {
  const { settings, client, mock } = clientWith(() => jsonResponse(searchPayload()))
  const result = await runSearch({ settings, client }, { query: ' 图书馆 ', kind: 'library', limit: 5, offset: 0 })

  const url = mock.calls[0].url
  assert.equal(url.pathname, '/api/searcher/search')
  assert.equal(url.searchParams.get('q'), '图书馆')
  assert.equal(url.searchParams.get('kind'), 'library')
  assert.equal(url.searchParams.get('limit'), '5')
  assert.equal(url.searchParams.get('offset'), '0')
  assert.equal(url.searchParams.get('resource_type'), null)

  assert.equal(result.ok, true)
  assert.equal(result.query, '图书馆')
  assert.equal(result.kind, 'library')
  assert.equal(result.status, 'ok')
  assert.equal(result.total, 120)
  assert.equal(result.next_offset, 10)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.notices, ['馆方索引部分可用'])

  const hit = result.results[0]
  assert.equal(hit.title, '图书馆借阅规则')
  assert.equal(hit.url, 'https://www.eitech.edu.cn/library/rules')
  assert.ok(hit.snippet.length <= 600)
  assert.equal(hit.evidence.length, 3)
  for (const leaked of ['score', 'visibility', 'document_path', 'internal_path', 'cookie']) {
    assert.equal(Object.hasOwn(hit, leaked), false, leaked)
  }
  assert.doesNotMatch(JSON.stringify(result), /leaked-cookie-value/)
})

test('search omits unsafe URLs and empty optional fields', () => {
  const result = mapSearchResponse(
    searchPayload({
      next_offset: null,
      total: 1,
      results: [{ rank: 1, kind: 'web', title: 't', snippet: 's', url: 'javascript:alert(1)', site: 'x', internal: 'drop' }],
    }),
    { query: 'q', kind: 'all', limit: 10, offset: 0 },
  )
  assert.equal(result.truncated, false)
  assert.equal(Object.hasOwn(result.results[0], 'url'), false)
  assert.equal(Object.hasOwn(result.results[0], 'internal'), false)
})

test('search pagination marks truncation from the service fields', () => {
  const page = mapSearchResponse(searchPayload({ total: 4, next_offset: null, results: [] }), {
    query: 'q',
    kind: 'all',
    limit: 10,
    offset: 0,
  })
  assert.equal(page.truncated, true)
  const last = mapSearchResponse(searchPayload({ total: 1, next_offset: null, results: [{ title: 'a', snippet: 'b', site: 'c', kind: 'web', rank: 1 }] }), {
    query: 'q',
    kind: 'all',
    limit: 10,
    offset: 0,
  })
  assert.equal(last.truncated, false)
})

test('kind enum exposes public kinds only, never forum', () => {
  assert.deepEqual([...SEARCH_KINDS], ['all', 'book', 'library', 'faculty', 'web'])
  assert.throws(() => validateSearchArguments({ query: 'x', kind: 'forum' }), /kind 只能是/)
  assert.throws(() => validateSearchArguments({ query: 'x', kind: 'private' }), /kind 只能是/)
})

test('argument validation enforces ranges and the resource_type cross-field rules', () => {
  assert.throws(() => validateSearchArguments({ query: '' }), /1 到 140/)
  assert.throws(() => validateSearchArguments({ query: 'q'.repeat(141) }), /1 到 140/)
  assert.throws(() => validateSearchArguments({ query: 'x', limit: 0 }), /1 到 25/)
  assert.throws(() => validateSearchArguments({ query: 'x', limit: 26 }), /1 到 25/)
  assert.throws(() => validateSearchArguments({ query: 'x', limit: 2.5 }), /1 到 25/)
  assert.throws(() => validateSearchArguments({ query: 'x', offset: -1 }), /offset/)
  assert.throws(() => validateSearchArguments({ query: 'x', resource_type: 'articles' }), /kind=library 或 kind=book/)
  assert.throws(() => validateSearchArguments({ query: 'x', kind: 'book', resource_type: 'articles' }), /kind=book/)
  assert.throws(() => validateSearchArguments({ query: 'x', kind: 'library', resource_type: 'nope' }), /resource_type 只能是/)

  const parsed = validateSearchArguments({ query: ' x ', kind: 'library', resource_type: 'articles', limit: 3, offset: 6 })
  assert.deepEqual(parsed, { query: 'x', kind: 'library', limit: 3, offset: 6, resourceType: 'articles' })
  const defaults = validateSearchArguments({ query: 'x' })
  assert.deepEqual(defaults, { query: 'x', kind: 'all', limit: 10, offset: 0, resourceType: '' })
})

test('resource_type is forwarded only when set', async () => {
  const { settings, client, mock } = clientWith(() => jsonResponse(searchPayload({ results: [] })))
  await runSearch({ settings, client }, { query: 'x', kind: 'library', resource_type: 'journals' })
  assert.equal(mock.calls[0].url.searchParams.get('resource_type'), 'journals')
  await runSearch({ settings, client }, { query: 'x' })
  assert.equal(mock.calls[1].url.searchParams.get('resource_type'), null)
})

test('a 401 on public search becomes an error that explains the missing cookie', async () => {
  const { settings, client } = clientWith(() =>
    jsonResponse({ detail: 'eit_session=leaked-cookie-value 已失效' }, { status: 401 }),
  )
  const result = await runSearch({ settings, client }, { query: '论坛' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'error')
  assert.deepEqual(result.results, [])
  assert.equal(result.error.code, 'unauthorized')
  assert.equal(result.error.status, 401)
  assert.ok(result.notices[0].includes('公开检索未携带会话凭据'))
  assert.ok(result.notices[0].includes('baseUrl、部署入口或反向代理鉴权'))
  assert.doesNotMatch(result.error.message, /需要有效的/)
  assert.doesNotMatch(JSON.stringify(result), /leaked-cookie-value/)
  const rendered = renderSearch(result)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /公开检索未携带会话凭据/)
})

test('a 503 on search maps onto service_unavailable', async () => {
  const { settings, client } = clientWith(() => jsonResponse({ detail: '索引未就绪' }, { status: 503 }))
  const result = await runSearch({ settings, client }, { query: 'x' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'service_unavailable')
  assert.match(result.error.message, /服务端未就绪或暂时不可用/)
})

test('a 500 error stays bounded and redacted', async () => {
  const { settings, client } = clientWith(() =>
    jsonResponse({ detail: `upstream exploded eit_session=leaked-cookie-value ${'z'.repeat(900)}` }, { status: 500 }),
  )
  const result = await runSearch({ settings, client }, { query: 'x' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'http_status')
  assert.ok(result.error.message.length <= 280)
  assert.doesNotMatch(JSON.stringify(result), /leaked-cookie-value/)
})

test('search render marks untrusted external data and includes URLs', async () => {
  const { settings, client } = clientWith(() => jsonResponse(searchPayload()))
  const result = await runSearch({ settings, client }, { query: '图书馆' })
  const [{ type, text }] = renderSearch(result)
  assert.equal(type, 'text')
  assert.match(text, /不可信/)
  assert.match(text, /https:\/\/www\.eitech\.edu\.cn\/library\/rules/)
  assert.match(text, /下一页：offset=10/)
  assert.ok(text.length < 6000)
})

test('search tool advertises the public kind enum and is concurrency-safe', () => {
  const settings = settingsFor()
  const [{}, search] = buildToolDefinitions({ settings, client: createNexusClient({ settings, fetchImpl: mockFetch(() => jsonResponse({})).fetchImpl }) })
  assert.equal(search.name, 'eit_nexus_search')
  assert.equal(typeof search.isConcurrencySafe, 'function')
  assert.equal(search.isConcurrencySafe(), true)
  assert.equal(search.parameters.type, 'object')
  assert.deepEqual(search.parameters.properties.kind.enum, [...SEARCH_KINDS])
  assert.deepEqual(search.parameters.required, ['query'])
  assert.equal(search.parameters.additionalProperties, false)
  assert.equal(search.output.schema.type, 'object')
  assert.deepEqual(search.output.schema.properties.status.enum, ['ok', 'partial', 'login_required', 'error'])
  assert.deepEqual(search.output.schema.properties.next_offset.oneOf, [{ type: 'integer' }, { type: 'null' }])
  assert.deepEqual(search.output.schema.required, [
    'ok',
    'query',
    'kind',
    'status',
    'total',
    'offset',
    'next_offset',
    'results',
    'notices',
    'truncated',
  ])
})

test('search forwards the caller abort signal to fetch', async () => {
  const { settings, client, mock } = clientWith(() => jsonResponse(searchPayload()))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(runSearch({ settings, client }, { query: 'x' }, { signal: controller.signal }), (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
  assert.equal(mock.calls.length, 0)
})

test('an abort in the middle of a search rejects as aborted', async () => {
  const { hangingFetch } = await import('./support.js')
  const hanging = hangingFetch()
  const settings = settingsFor()
  const client = createNexusClient({ settings, fetchImpl: hanging.fetchImpl })
  const controller = new AbortController()
  const pending = runSearch({ settings, client }, { query: 'x' }, { signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
})

import test from 'node:test'
import assert from 'node:assert/strict'

import { createNexusClient } from '../src/client.js'
import { buildToolDefinitions } from '../src/tools/index.js'
import { runStatus, summarizeBootstrap, summarizeIndex } from '../src/tools/status.js'
import { jsonResponse, mockFetch, settingsFor } from './support.js'

const BOOTSTRAP = {
  model: 'deepseek-v4-flash',
  native_login: true,
  version: '2026.12.1',
  search_language: 'zh-v3',
  booking_schedule: true,
  document_files: false,
  spark: true,
  spark_sources_version: 12,
  student_answers_version: 'SA-9',
  print_extensions: ['.pdf', '.docx'],
  user: { id: 'u-1', student: '2024001', connection: { choices: [{ id: 'deepseek' }] } },
  cookie: 'eit_session=leaked-cookie-value',
  notices: ['来源暂时不可读'],
}

const INDEX = {
  state: 'running',
  model: 'release-42',
  generation: 7,
  last_batch: 1764970000,
  ranker: { features: 7, temporal_weight: 0.2 },
  sources: { web: { known: 120, checked: 117, retrying: 3 }, faculty: { known: 30, checked: 30, retrying: 0 } },
  crawl_jobs: { waiting: 4, failed: 1 },
  collectors: { firecrawl: { installed: true, extracted: 3 } },
  notices: ['catalogue: 馆方暂时不可读'],
  coverage: { public_sites: { ['x'.repeat(4000)]: {} }, account_pages_on_read: { student: 9 } },
}

function clientWith(handler) {
  const mock = mockFetch(handler)
  const settings = settingsFor()
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  return { settings, client, mock }
}

test('status merges both public endpoints and keeps only safe fields', async () => {
  const { settings, client, mock } = clientWith((call) => {
    if (call.url.pathname === '/api/bootstrap') return jsonResponse(BOOTSTRAP)
    if (call.url.pathname === '/api/searcher/index-status') return jsonResponse(INDEX)
    throw new Error('unexpected')
  })
  // A path-only base (no trailing slash) still resolves both endpoints.
  const result = await runStatus({ settings, client })
  assert.equal(mock.calls.length, 2)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'ok')
  assert.equal(result.baseUrl, 'https://nexus.test')

  assert.equal(result.bootstrap.ok, true)
  const bootstrap = result.bootstrap.summary
  assert.equal(bootstrap.model, 'deepseek-v4-flash')
  assert.equal(bootstrap.native_login, true)
  assert.deepEqual(bootstrap.print_extensions, ['.pdf', '.docx'])
  assert.equal(Object.hasOwn(bootstrap, 'user'), false)
  assert.equal(Object.hasOwn(bootstrap, 'cookie'), false)
  assert.doesNotMatch(JSON.stringify(result), /leaked-cookie-value/)

  const index = result.index.summary
  assert.equal(index.state, 'running')
  assert.equal(index.generation, 7)
  assert.deepEqual(index.ranker, { features: 7, temporal_weight: 0.2 })
  assert.equal(index.sources.web.retrying, 3)
  assert.equal(index.sources.faculty.checked, 30)
  assert.deepEqual(index.collectors, { firecrawl: { installed: true, extracted: 3 } })
  assert.deepEqual(index.notices, ['catalogue: 馆方暂时不可读'])
  assert.equal(Object.hasOwn(index, 'coverage'), false)
})

test('status is partial when one endpoint fails and keeps the error sanitized', async () => {
  const { settings, client } = clientWith((call) => {
    if (call.url.pathname === '/api/bootstrap') return jsonResponse(BOOTSTRAP)
    return jsonResponse({ detail: '索引服务暂时不可用 eit_session=leaked-cookie-value' }, { status: 503 })
  })
  const result = await runStatus({ settings, client })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'partial')
  assert.equal(result.bootstrap.ok, true)
  assert.equal(result.index.ok, false)
  assert.equal(result.index.error.code, 'service_unavailable')
  assert.match(result.index.error.message, /HTTP 503/)
  assert.match(result.index.error.message, /服务端未就绪或暂时不可用/)
  assert.doesNotMatch(JSON.stringify(result), /leaked-cookie-value/)
})

test('status is an error when both endpoints fail', async () => {
  const { settings, client } = clientWith(() => {
    throw new Error('ECONNREFUSED')
  })
  const result = await runStatus({ settings, client })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'error')
  assert.equal(result.bootstrap.error.code, 'network')
  assert.equal(result.index.error.code, 'network')
})

test('status refuses to run with an already-aborted signal', async () => {
  const { settings, client, mock } = clientWith(() => jsonResponse(BOOTSTRAP))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(runStatus({ settings, client }, { signal: controller.signal }), (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
  assert.equal(mock.calls.length, 0)
})

test('summarizeIndex bounds long lists and objects', () => {
  const manySources = {}
  for (let i = 0; i < 40; i += 1) manySources[`kind-${i}`] = { known: i, checked: i, retrying: 0 }
  const summary = summarizeIndex({
    state: 'running',
    sources: manySources,
    notices: Array.from({ length: 20 }, () => 'x'.repeat(500)),
    crawl_jobs: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`phase-${i}`, i])),
  })
  assert.equal(Object.keys(summary.sources).length, 12)
  assert.equal(summary.notices.length, 5)
  assert.ok(summary.notices.every((notice) => notice.length <= 200))
  assert.equal(Object.keys(summary.crawl_jobs).length, 8)
})

test('summarizeBootstrap tolerates unknown and non-scalar values', () => {
  assert.deepEqual(summarizeBootstrap(null), {})
  assert.deepEqual(summarizeBootstrap({ model: { nested: true } }), {})
  assert.deepEqual(summarizeBootstrap({ model: 'm', print_extensions: [1, { x: 1 }, 'a'] }), { model: 'm', print_extensions: [1, 'a'] })
})

test('status tool is concurrency-safe, object-schema based, and renders text', async () => {
  const { settings, client } = clientWith((call) =>
    call.url.pathname === '/api/bootstrap' ? jsonResponse(BOOTSTRAP) : jsonResponse(INDEX),
  )
  const [statusTool] = buildToolDefinitions({ settings, client })
  assert.equal(statusTool.name, 'eit_nexus_status')
  assert.equal(typeof statusTool.isConcurrencySafe, 'function')
  assert.equal(statusTool.isConcurrencySafe(), true)
  assert.equal(statusTool.parameters.type, 'object')
  assert.equal(statusTool.output.schema.type, 'object')
  const value = await statusTool.execute({}, {})
  const rendered = statusTool.output.render({}, value)
  assert.equal(Array.isArray(rendered), true)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /bootstrap/)
  assert.match(rendered[0].text, /index/)
  assert.match(rendered[0].text, /running/)
  // Notices are rendered as bounded lines, not just a count.
  assert.match(rendered[0].text, /提示：catalogue: 馆方暂时不可读/)
  assert.doesNotMatch(rendered[0].text, /notices=/)
})

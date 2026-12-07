/**
 * Behaviour tests for src/query-info.js (day normalisation, read-only schedule /
 * venue / summary cards) and the chat `day` parameter wiring in runChat.
 * All stubs are local; no network, no real credentials.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createNexusClient } from '../src/client.js'
import {
  CHAT_OUTPUT_SCHEMA,
  CHAT_PARAMETERS,
  chatPresentationMeta,
  renderChat,
  runChat,
  validateChatArguments,
} from '../src/tools/chat.js'
import { loadQueryInfo, normalizeQueryDay } from '../src/query-info.js'
import { jsonResponse, mockFetch, settingsFor, sseFrame, streamResponse } from './support.js'

const DAY = '2026-03-05'
// Exact-value sentinel the masker must scrub; it is not any real credential.
const NEEDLE = 'sekret-cookie-value'
const COOKIE_VALUE = 'cookie-value-for-tests'
const ENV_NAME = 'EIT_NEXUS_SESSION_COOKIE'

const SCHEDULE_SOURCE = 'https://eis.eitech.edu.cn/home/#/schedule'

function chatSettings() {
  return settingsFor({ enableChat: true })
}

function baseResult(overrides = {}) {
  return { ok: true, chatId: 'chat-1', answer: '已核对当日安排。', actions: [], ...overrides }
}

const opts = { secrets: [NEEDLE] }

/** Client double with call ledgers; only the supplied capabilities exist. */
function fakeClient({ calendar, task, evidence, campus } = {}) {
  const calls = { calendar: [], task: [], evidence: [], campus: [] }
  const client = { calls }
  if (calendar) {
    client.calendarEvents = async (start, end) => {
      calls.calendar.push({ start, end })
      return calendar()
    }
  }
  if (task) {
    client.currentTask = async (chatId) => {
      calls.task.push(chatId)
      return task()
    }
  }
  if (evidence) {
    client.taskEvidence = async (chatId, taskId, ref) => {
      calls.evidence.push(ref)
      return evidence(ref)
    }
  }
  if (campus) {
    client.campusScheduleCard = async (day, authorized) => {
      calls.campus.push({ day, authorized })
      return campus(day)
    }
  }
  return client
}

const venueTask = () => ({ task: { id: 'task-9', steps: [{ tool: 'campus_venue_availability', ref: 'ev-1' }] } })

/**
 * 1) normalizeQueryDay accepts only real calendar dates, and the chat tool's
 * day argument follows the same rule.
 */
test('normalizeQueryDay keeps real YYYY-MM-DD dates and rejects everything else', () => {
  for (const valid of ['2026-03-05', ' 2026-03-05 ', '2024-02-29', '2026-12-31', '2000-01-01']) {
    assert.equal(normalizeQueryDay(valid), valid.trim(), valid)
  }
  for (const invalid of [
    '', '   ', '2026-2-5', '20260305', '2026-03-05T00:00:00Z', '2026-02-30', '2026-13-01',
    '2026-01-00', '2025-02-29', 'not-a-day', '99999-01-01', 20260305, null, undefined, { d: DAY },
  ]) {
    assert.equal(normalizeQueryDay(invalid), '', JSON.stringify(invalid))
  }

  assert.deepEqual(validateChatArguments({ text: '查场地', day: ` ${DAY} ` }), { text: '查场地', chatId: '', day: DAY })
  assert.deepEqual(validateChatArguments({ text: 'hi' }), { text: 'hi', chatId: '', day: '' })
  assert.throws(() => validateChatArguments({ text: 'hi', day: '2026-02-30' }), (error) => error.code === 'invalid_arguments')
  assert.throws(() => validateChatArguments({ text: 'hi', day: '明天' }), (error) => error.code === 'invalid_arguments')

  assert.ok(CHAT_PARAMETERS.properties.day)
  assert.match(CHAT_PARAMETERS.properties.day.description, /YYYY-MM-DD/)
  assert.deepEqual(CHAT_PARAMETERS.required, ['text'])
  assert.equal(CHAT_PARAMETERS.additionalProperties, false)

  const infoCard = CHAT_OUTPUT_SCHEMA.properties.infoCards
  assert.equal(infoCard.type, 'array')
  assert.deepEqual(infoCard.items.required, ['id', 'kind', 'title', 'day'])
  assert.deepEqual(infoCard.items.properties.kind.enum, ['schedule', 'venue_availability', 'query_summary'])
  assert.deepEqual(infoCard.items.properties.events.items.required, ['title', 'start', 'end'])
})

/**
 * 2) The calendar GET maps only `source=school` events into a schedule card,
 * filters broken rows, bounds lengths, scrubs secrets, and uses [day, day+1).
 */
test('calendar events fold into a schedule card of school rows only, bounded and redacted', async () => {
  const client = fakeClient({
    calendar: () => ({
      events: [
        { source: 'school', title: '高等数学', start: '8:30', end: '9:15', location: 'G1-101' },
        { source: 'personal', title: `私人日程 ${NEEDLE}`, start: '12:00', end: '13:00' },
        { source: 'school', title: '', start: '10:00', end: '11:00' },
        { source: 'school', title: '没有可用时间', start: 'not a time', end: '15:00' },
        { source: 'school', title: `实验 ${NEEDLE}`, start: '14:00:00', end: '15:40', location: '  ' },
        'garbage',
      ],
    }),
  })
  const info = await loadQueryInfo(client, baseResult(), { day: DAY }, opts)
  assert.deepEqual(client.calls.calendar, [{ start: DAY, end: '2026-03-06' }])
  assert.deepEqual(info.infoCards, [{
    id: 'schedule-2026-03-05',
    kind: 'schedule',
    title: '课程安排',
    day: DAY,
    source: SCHEDULE_SOURCE,
    events: [
      { title: '高等数学', start: '08:30', end: '09:15', location: 'G1-101' },
      { title: '实验 [redacted]', start: '14:00', end: '15:40' },
    ],
  }])
  const surface = JSON.stringify(info)
  assert.ok(!surface.includes('私人日程'), 'personal events must not leak into the card')
  assert.ok(!surface.includes(NEEDLE))

  // Length caps: at most 24 events, titles clipped to 160 characters.
  const many = fakeClient({
    calendar: () => ({
      events: Array.from({ length: 30 }, (_, index) => ({
        source: 'school', title: index === 0 ? 'x'.repeat(200) : `课${index}`, start: '08:00', end: '09:00',
      })),
    }),
  })
  const capped = await loadQueryInfo(many, baseResult(), { day: DAY }, opts)
  assert.equal(capped.infoCards[0].events.length, 24)
  assert.equal(capped.infoCards[0].events[0].title.length, 160)
  assert.match(capped.infoCards[0].events[0].title, /…$/)
  assert.equal(capped.infoCards[0].events[23].title, '课23')

  // Year boundary in the [start, end) window, and a missing calendar payload.
  const dec31 = fakeClient({ calendar: () => ({ events: [] }) })
  const emptyDay = await loadQueryInfo(dec31, baseResult({ answer: '' }), { day: '2026-12-31' }, opts)
  assert.deepEqual(dec31.calls.calendar, [{ start: '2026-12-31', end: '2027-01-01' }])
  assert.deepEqual(emptyDay.infoCards, [{
    id: 'schedule-2026-12-31',
    kind: 'schedule',
    title: '课程安排',
    day: '2026-12-31',
    source: SCHEDULE_SOURCE,
    events: [],
  }], 'an answered calendar keeps an empty schedule card instead of falling back to a summary')
  const brokenCal = fakeClient({ calendar: () => ({ notEvents: true }) })
  const fallback = await loadQueryInfo(brokenCal, baseResult(), { day: DAY }, opts)
  assert.equal(fallback.infoCards[0].kind, 'query_summary')
})

/**
 * 3) A `campus_venue_availability` step ref is fetched through taskEvidence and
 * the venue/ground/slot/court/paid/price/source fields land exactly on the card.
 */
test('venue evidence becomes a venue_availability card with bounded slots', async () => {
  const client = fakeClient({
    task: () => ({
      task: {
        id: 'task-9',
        steps: [
          { tool: 'other_tool', ref: 'ev-1' },
          { tool: 'campus_venue_availability', ref: 'bad ref' },
          { tool: 'campus_venue_availability', ref: 'ev-1' },
        ],
      },
    }),
    evidence: () => ({
      data: {
        day: DAY,
        sport: '羽毛球',
        source: 'https://arena.test/badminton',
        checked_at: '2026-03-04 22:10',
        availability: [
          {
            venue: '风雨体育馆',
            grounds: ['A1', 'A2', 'A3', 'A4', 'A5', { bad: 1 }],
            slots: [
              { court: '1号场', start: '18:00', end: '19:00', paid: true, price: `¥40 ${NEEDLE}` },
              { start: '19:00', end: '20:00' },
              { start: '', end: '21:00' },
              { end: '22:00' },
            ],
          },
          { venue: '', slots: [{ start: '08:00', end: '09:00' }] },
          { venue: '无时段馆', slots: [] },
        ],
        unverified: [
          { venue: '网球场', reason: '需现场核验' },
          { venue: NEEDLE },
          'garbage',
        ],
      },
    }),
  })
  const info = await loadQueryInfo(client, baseResult(), { day: DAY }, opts)
  assert.deepEqual(client.calls.task, ['chat-1'])
  assert.deepEqual(client.calls.evidence, ['ev-1'], 'only valid refs on matching tools are fetched')
  assert.equal(info.infoCards.length, 1)
  assert.deepEqual(info.infoCards[0], {
    id: 'venue-ev-1',
    kind: 'venue_availability',
    title: '羽毛球 · 可约时段',
    day: DAY,
    source: 'https://arena.test/badminton',
    checkedAt: '2026-03-04 22:10',
    groups: [{
      venue: '风雨体育馆',
      ground: 'A1、A2、A3、A4',
      slots: [
        { start: '18:00', end: '19:00', paid: true, court: '1号场', price: '¥40 [redacted]' },
        { start: '19:00', end: '20:00', paid: false },
      ],
    }],
    notices: ['网球场：需现场核验', '[redacted]'],
  })
  assert.ok(!JSON.stringify(info).includes(NEEDLE))

  // Empty evidence still reports honestly instead of inventing slots.
  const empty = fakeClient({
    task: venueTask,
    evidence: () => ({ data: { day: DAY, availability: [{ venue: '空馆', slots: [] }] } }),
  })
  const emptyInfo = await loadQueryInfo(empty, baseResult(), { day: DAY }, opts)
  assert.deepEqual(emptyInfo.infoCards[0].groups, [])
  assert.deepEqual(emptyInfo.infoCards[0].notices, ['本轮证据中没有可约时段。'])
  assert.equal(emptyInfo.infoCards[0].title, '场馆可约时段')
})

/**
 * 4) campus_section evidence degrades to a schedule card when the calendar is
 * unavailable, and loses to the calendar when the calendar does answer.
 */
test('campus_section degrades to a schedule card when the calendar is unavailable', async () => {
  const sectionData = () => ({
    data: {
      source: 'https://eis.test/schedule',
      days: [
        { date: '2026-02-30', events: [{ title: '无效日期', time: '08:00-09:00' }] },
        {
          date: DAY,
          events: [
            { title: '线性代数', time: '08:00–09:40', location: 'G2-205' },
            { title: '无时间课', time: '??' },
            { title: '早课', time: '7:00 - 8:00' },
            { title: '夜场', time: '23:30-24:00' },
          ],
        },
      ],
    },
  })
  const client = fakeClient({
    task: () => ({ task: { id: 't2', steps: [{ tool: 'campus_section', ref: 'sec-1' }] } }),
    evidence: sectionData,
  })
  const info = await loadQueryInfo(client, baseResult(), { day: DAY }, opts)
  assert.equal(Object.hasOwn(client, 'calendarEvents'), false, 'no calendar capability exists in this scenario')
  assert.deepEqual(info.infoCards, [{
    id: 'schedule-2026-03-05',
    kind: 'schedule',
    title: '课程安排',
    day: DAY,
    source: 'https://eis.test/schedule',
    events: [
      { title: '线性代数', start: '08:00', end: '09:40', location: 'G2-205' },
      { title: '早课', start: '07:00', end: '08:00' },
      { title: '夜场', start: '23:30', end: '24:00' },
    ],
  }])

  // When the calendar answers, the section evidence must not duplicate it.
  const both = fakeClient({
    calendar: () => ({ events: [{ source: 'school', title: '体育课', start: '16:00', end: '17:00' }] }),
    task: () => ({ task: { id: 't2', steps: [{ tool: 'campus_section', ref: 'sec-1' }] } }),
    evidence: sectionData,
  })
  const deduped = await loadQueryInfo(both, baseResult(), { day: DAY }, opts)
  assert.equal(deduped.infoCards.length, 1)
  assert.equal(deduped.infoCards[0].source, SCHEDULE_SOURCE)
  assert.deepEqual(deduped.infoCards[0].events, [{ title: '体育课', start: '16:00', end: '17:00' }])

  // A failing calendar GET also degrades to the section evidence.
  const failing = fakeClient({
    calendar: () => {
      throw new Error('calendar 503')
    },
    task: () => ({ task: { id: 't2', steps: [{ tool: 'campus_section', ref: 'sec-1' }] } }),
    evidence: sectionData,
  })
  const degraded = await loadQueryInfo(failing, baseResult(), { day: DAY }, opts)
  assert.equal(degraded.infoCards[0].id, 'schedule-2026-03-05')
  assert.equal(degraded.infoCards[0].source, 'https://eis.test/schedule')
})

/**
 * 5) With no structured evidence the query_summary card labels the answer as
 * unverified; any booking action suppresses the summary entirely.
 */
test('query_summary states the answer is not a structured receipt, unless a booking exists', async () => {
  const info = await loadQueryInfo(
    fakeClient({ task: () => null }),
    baseResult({ answer: `下午有课。\n场地待核验 ${NEEDLE}` }),
    { day: DAY },
    opts,
  )
  assert.deepEqual(info.infoCards, [{
    id: 'summary-2026-03-05',
    kind: 'query_summary',
    title: '查询摘要（未获得结构化回执）',
    day: DAY,
    source: '',
    summary: '下午有课。\n场地待核验 [redacted]',
    events: [],
    groups: [],
    notices: ['以下内容由 Nexus 原回答转述，未作为精确课程表或场地数据核对。'],
  }])
  assert.ok(!JSON.stringify(info.infoCards).includes(NEEDLE), 'cards are scrubbed even while the echoed raw answer still carries it')

  const withBooking = await loadQueryInfo(fakeClient({ task: () => null }), baseResult({
    actions: [{ id: 'b1', kind: 'booking', status: 'confirmed' }],
  }), { day: DAY }, opts)
  assert.deepEqual(withBooking.infoCards, [], 'a booking turn must not gain an unverified summary card')

  const noAnswer = await loadQueryInfo(fakeClient({}), baseResult({ answer: '' }), { day: DAY }, opts)
  assert.deepEqual(noAnswer.infoCards, [])

  // The summary surface is capped for presentation like the other cards.
  const manyCards = { infoCards: Array.from({ length: 6 }, (_, index) => ({ id: `s${index}`, kind: 'query_summary', title: 't', day: DAY })) }
  const meta = chatPresentationMeta({ day: DAY }, { ...baseResult(), ...manyCards })
  assert.equal(meta.infoCards.length, 4)
  assert.deepEqual(meta.cards, [])
  const metaEmpty = chatPresentationMeta({ day: DAY }, baseResult())
  assert.equal(Object.hasOwn(metaEmpty, 'infoCards'), false)
})

/**
 * 6) Without a usable day (or chat id) the module is inert: no client call at
 * all, and infoCards is present as an empty array.
 */
test('loadQueryInfo without a day makes no client calls and returns empty infoCards', async () => {
  const client = fakeClient({ calendar: () => ({}), task: venueTask, evidence: () => ({}) })
  const noDay = await loadQueryInfo(client, baseResult(), { day: '' }, opts)
  assert.deepEqual(noDay.infoCards, [])
  assert.deepEqual(client.calls.calendar, [])
  assert.deepEqual(client.calls.task, [])
  assert.deepEqual(client.calls.evidence, [])
  assert.equal(noDay.ok, true, 'the chat result itself is passed through untouched')

  for (const chatId of ['', 'a/b', 'x'.repeat(129)]) {
    const idle = fakeClient({ calendar: () => ({}), task: venueTask, evidence: () => ({}) })
    const out = await loadQueryInfo(idle, baseResult({ chatId }), { day: DAY }, opts)
    assert.deepEqual(out.infoCards, [], `chatId ${chatId}`)
    assert.deepEqual(idle.calls.calendar, [])
    assert.deepEqual(idle.calls.task, [])
  }
})

/**
 * 7) Task, evidence and calendar failures all degrade safely: the turn result
 * survives and only honest fallback cards appear.
 */
test('failing task, evidence or calendar reads degrade to the summary card', async () => {
  const boom = () => {
    throw new Error('service unavailable')
  }
  const allFail = fakeClient({ calendar: boom, task: boom, evidence: boom })
  const summary = await loadQueryInfo(allFail, baseResult({ answer: '今日安排见正文。' }), { day: DAY }, opts)
  assert.equal(summary.ok, true)
  assert.equal(summary.infoCards.length, 1)
  assert.equal(summary.infoCards[0].kind, 'query_summary')
  assert.equal(allFail.calls.evidence.length, 0, 'a failed task fetch must not start evidence reads')

  // Task present, evidence rejected: still only the honest summary.
  const evidenceFails = fakeClient({ task: venueTask, evidence: boom })
  const info2 = await loadQueryInfo(evidenceFails, baseResult(), { day: DAY }, opts)
  assert.deepEqual(info2.infoCards.map((card) => card.kind), ['query_summary'])

  // Evidence resolves but the payload shape is junk.
  const junk = await loadQueryInfo(
    fakeClient({ task: venueTask, evidence: () => ({ data: { day: 'nope', availability: 'x' } }) }),
    baseResult(),
    { day: DAY },
    opts,
  )
  assert.deepEqual(junk.infoCards.map((card) => card.kind), ['query_summary'])
  const noEnvelope = await loadQueryInfo(fakeClient({ task: venueTask, evidence: () => null }), baseResult(), { day: DAY }, opts)
  assert.deepEqual(noEnvelope.infoCards.map((card) => card.kind), ['query_summary'])

  // Task without a usable id or refs: no evidence GETs happen.
  const badTask = fakeClient({
    task: () => ({ task: { id: 'a b', steps: [{ tool: 'campus_venue_availability', ref: 'ev-1' }] } }),
    evidence: () => ({ data: null }),
  })
  await loadQueryInfo(badTask, baseResult(), { day: DAY }, opts)
  assert.deepEqual(badTask.calls.evidence, [])
  const shape = await loadQueryInfo(fakeClient({ task: () => 'not a record' }), baseResult(), { day: DAY }, opts)
  assert.deepEqual(shape.infoCards.map((card) => card.kind), ['query_summary'])
})

/**
 * 8) End-to-end with the real client and a fetch stub: runChat(day=…) must issue
 * the read-only GETs with the right query window and expose infoCards in the
 * result, the presentation meta and the rendered warning line.
 */
test('runChat with day issues calendar/task GETs and surfaces infoCards', async () => {
  const school = { source: 'school', title: '软件工程', start: '10:00', end: '11:40', location: `G1-305 ${COOKIE_VALUE}` }
  const personal = { source: 'personal', title: '牙医预约', start: '15:00' }
  const venueData = {
    day: DAY,
    sport: '羽毛球',
    source: 'https://arena.test/badminton',
    checked_at: '2026-03-04 22:10',
    availability: [{
      venue: '风雨体育馆',
      grounds: ['A1', 'A2'],
      slots: [{ court: '1号场', start: '18:00', end: '19:00', paid: true, price: '¥40' }],
    }],
    unverified: [],
  }
  const mock = mockFetch((call) => {
    const { pathname } = call.url
    const method = String(call.init.method || 'GET')
    if (pathname === '/api/chats') return jsonResponse({ id: 'chat-9', title: '新对话', updated: 0 })
    if (pathname.endsWith('/send')) return streamResponse([sseFrame('delta', '今天有 1 节课。'), sseFrame('done', true)])
    if (pathname === '/api/calendar/events') return jsonResponse({ events: [school, personal] })
    if (pathname === '/api/chats/chat-9/task') {
      return jsonResponse({ task: { id: 't7', steps: [{ tool: 'campus_venue_availability', ref: 'ev-1' }] } })
    }
    if (pathname === '/api/chats/chat-9/task/t7/evidence/ev-1') return jsonResponse({ data: venueData })
    if (pathname === '/api/chats/chat-9') return jsonResponse({ id: 'chat-9', actions: [] })
    throw new Error(`unexpected request ${method} ${pathname}`)
  })
  const settings = chatSettings()
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat({ settings, client, env: { [ENV_NAME]: COOKIE_VALUE } }, { text: '查 3 月 5 日 场地和课表', day: DAY })

  assert.equal(result.ok, true)
  assert.equal(result.answer, '今天有 1 节课。')
  assert.deepEqual(result.infoCards, [
    {
      id: 'schedule-2026-03-05',
      kind: 'schedule',
      title: '课程安排',
      day: DAY,
      source: SCHEDULE_SOURCE,
      events: [{ title: '软件工程', start: '10:00', end: '11:40', location: 'G1-305 [redacted]' }],
    },
    {
      id: 'venue-ev-1',
      kind: 'venue_availability',
      title: '羽毛球 · 可约时段',
      day: DAY,
      source: 'https://arena.test/badminton',
      checkedAt: '2026-03-04 22:10',
      groups: [{ venue: '风雨体育馆', ground: 'A1、A2', slots: [{ start: '18:00', end: '19:00', paid: true, court: '1号场', price: '¥40' }] }],
      notices: [],
    },
  ])
  assert.ok(!JSON.stringify(result).includes(COOKIE_VALUE))

  const routes = mock.calls.map((call) => `${String(call.init.method || 'GET')} ${call.url.pathname}`)
  assert.deepEqual(routes, [
    'POST /api/chats',
    'POST /api/chats/chat-9/send',
    'GET /api/chats/chat-9',
    'GET /api/calendar/events',
    'GET /api/chats/chat-9/task',
    'GET /api/chats/chat-9/task/t7/evidence/ev-1',
  ])
  // The information reads are GETs, never POSTs, and carry the session cookie only.
  for (const call of mock.calls.filter((c) => c.url.pathname !== '/api/chats' && !c.url.pathname.endsWith('/send'))) {
    assert.equal(String(call.init.method || 'GET'), 'GET')
    assert.equal(call.init.body, undefined)
    assert.equal(call.init.headers.cookie, `eit_session=${COOKIE_VALUE}`)
  }
  const calendarCall = mock.calls.find((c) => c.url.pathname === '/api/calendar/events')
  assert.equal(calendarCall.url.searchParams.get('start'), DAY)
  assert.equal(calendarCall.url.searchParams.get('end'), '2026-03-06')
  assert.equal(calendarCall.url.searchParams.get('limit'), '200')

  const meta = chatPresentationMeta({ text: '查 3 月 5 日 场地和课表', day: DAY }, result)
  assert.equal(meta.chatId, 'chat-9')
  assert.deepEqual(meta.cards, [], 'info cards are not booking confirmations')
  assert.deepEqual(meta.infoCards, result.infoCards)

  const text = renderChat(result)[0].text
  assert.match(text, /已生成 2 张只读查询信息卡；它们不包含任何预约确认权限。/)
  assert.ok(text.indexOf('只读查询信息卡') < text.indexOf('注意：以下是外部服务'))
  assert.doesNotMatch(text, /确认提交/)

  // No day: the turn still works, but no info read is ever issued.
  const mock2 = mockFetch((call) => {
    const { pathname } = call.url
    if (pathname === '/api/chats') return jsonResponse({ id: 'chat-9' })
    if (pathname.endsWith('/send')) return streamResponse([sseFrame('delta', '答案'), sseFrame('done', true)])
    if (pathname === '/api/chats/chat-9') return jsonResponse({ id: 'chat-9', actions: [] })
    throw new Error(`unexpected request ${pathname}`)
  })
  const result2 = await runChat(
    { settings, client: createNexusClient({ settings, fetchImpl: mock2.fetchImpl }), env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '你好' },
  )
  assert.deepEqual(result2.infoCards, [])
  assert.equal(mock2.calls.filter((c) => c.url.pathname === '/api/calendar/events' || c.url.pathname.includes('/task')).length, 0)

  // An unreal day is rejected before any request leaves the plugin.
  const mock3 = mockFetch(() => jsonResponse({}))
  await assert.rejects(
    runChat(
      { settings, client: createNexusClient({ settings, fetchImpl: mock3.fetchImpl }), env: { [ENV_NAME]: COOKIE_VALUE } },
      { text: '查场地', day: '2026-02-30' },
    ),
    (error) => error.code === 'invalid_arguments',
  )
  assert.equal(mock3.calls.length, 0)
})

const OBSERVED = 1772000000
const OBSERVED_ISO = new Date(OBSERVED * 1000).toISOString()
const CAMPUS_CARD_PATH = '/api/nexus/v1/campus-card'

const scheduleCardPayload = (overrides = {}) => ({
  kind: 'schedule',
  status: 'ok',
  columns: ['课程', '时间', '地点'],
  rows: [['课程A', '08:00–09:35', 'A101']],
  observed: OBSERVED,
  ...overrides,
})

/**
 * 9) When the saved calendar has no school rows (or is broken), the existing
 * read-only Spotlight schedule card is consulted and mapped into the schedule
 * card with checkedAt; `empty` status is accepted, `unavailable`/errors keep the
 * original card or degrade, and nothing leaks the secrets.
 */
test('an empty calendar falls back to the read-only campus schedule card', async () => {
  const options = { secrets: [NEEDLE], campusEnvelope: '' }
  const client = fakeClient({ calendar: () => ({ events: [] }), campus: () => scheduleCardPayload() })
  const info = await loadQueryInfo(client, baseResult(), { day: DAY }, options)
  assert.deepEqual(client.calls.campus, [{ day: DAY, authorized: options }], 'a blank campusEnvelope skips the real encryption')
  assert.deepEqual(info.infoCards, [{
    id: 'schedule-2026-03-05',
    kind: 'schedule',
    title: '课程安排',
    day: DAY,
    source: SCHEDULE_SOURCE,
    checkedAt: OBSERVED_ISO,
    events: [{ title: '课程A', start: '08:00', end: '09:35', location: 'A101' }],
  }])
  assert.ok(!JSON.stringify(info.infoCards).includes(NEEDLE))

  // status=empty is accepted when there is no saved-calendar card to protect.
  const emptyStatus = fakeClient({
    calendar: () => ({ notEvents: true }),
    campus: () => scheduleCardPayload({ status: 'empty', rows: [], observed: undefined, message: `当日无课 ${NEEDLE}` }),
  })
  const emptied = await loadQueryInfo(emptyStatus, baseResult(), { day: DAY }, options)
  assert.deepEqual(emptied.infoCards, [{
    id: 'schedule-2026-03-05',
    kind: 'schedule',
    title: '课程安排',
    day: DAY,
    source: SCHEDULE_SOURCE,
    checkedAt: '',
    events: [],
    notices: ['当日无课 [redacted]'],
  }])

  // A non-empty card is never replaced by an empty campus answer; and a calendar
  // WITH school rows must not trigger the fallback at all.
  const kept = fakeClient({
    calendar: () => ({ events: [] }),
    campus: () => scheduleCardPayload({ status: 'empty', rows: [] }),
  })
  const keptInfo = await loadQueryInfo(kept, baseResult(), { day: DAY }, options)
  assert.deepEqual(keptInfo.infoCards, [{
    id: 'schedule-2026-03-05', kind: 'schedule', title: '课程安排', day: DAY, source: SCHEDULE_SOURCE, events: [],
  }], 'the original empty calendar card survives a status=empty fallback')
  const filled = fakeClient({
    calendar: () => ({ events: [{ source: 'school', title: '体育课', start: '16:00', end: '17:00' }] }),
    campus: () => scheduleCardPayload(),
  })
  await loadQueryInfo(filled, baseResult(), { day: DAY }, options)
  assert.deepEqual(filled.calls.campus, [], 'a calendar with school rows never hits the campus fallback')

  // unavailable / throwing / shape-broken campus answers degrade honestly.
  for (const campus of [
    () => scheduleCardPayload({ status: 'unavailable' }),
    () => {
      throw new Error('campus 503')
    },
    () => ({ kind: 'schedule', status: 'ok', columns: ['课程', '节次'], rows: [['课程A', '第一节', 'A101']] }),
    () => ({ kind: 'booking', status: 'ok', columns: ['课程', '时间'], rows: [] }),
  ]) {
    const degraded = fakeClient({ calendar: () => ({ notEvents: true }), campus, task: () => null })
    const out = await loadQueryInfo(degraded, baseResult({ answer: '安排见正文。' }), { day: DAY }, options)
    assert.deepEqual(out.infoCards.map((card) => card.kind), ['query_summary'], `fallback kept honest (${campus.toString().slice(0, 40)})`)
  }

  // Row hygiene: bad rows dropped, time formats normalised, secrets scrubbed.
  const messy = fakeClient({
    calendar: () => null,
    campus: () => scheduleCardPayload({
      observed: undefined,
      rows: [
        [`课程 ${NEEDLE}`, 'bad time', 'X1'],
        'garbage',
        { not: 'an array' },
        ['无时间', '', 'X2'],
        [`课程C ${NEEDLE}`, '7:00 - 8:00', ''],
        ['课程D', '23:30—24:00', 'D1'],
      ],
    }),
  })
  const messyInfo = await loadQueryInfo(messy, baseResult(), { day: DAY }, options)
  assert.deepEqual(messyInfo.infoCards[0].events, [
    { title: '课程C [redacted]', start: '07:00', end: '08:00' },
    { title: '课程D', start: '23:30', end: '24:00', location: 'D1' },
  ])
  assert.equal(messyInfo.infoCards[0].checkedAt, '')
  assert.ok(!JSON.stringify(messyInfo.infoCards).includes(NEEDLE))
})

/**
 * 10) With a real client and a campusEnvelope, the fallback first asks for a
 * grant challenge bound to the campus-card path, then sends the read-only
 * business POST with exactly {kind:'schedule', query:'', day}.
 */
test('the campus fallback seals a grant challenge for the campus-card path before the read-only POST', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  )
  const publicKey = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
  const ENVELOPE = 'fake-encrypted-campus-envelope'
  const mock = mockFetch((call) => {
    const { pathname } = call.url
    if (pathname === '/api/calendar/events') return jsonResponse({ events: [] })
    if (pathname === '/api/chats/chat-1/task') return jsonResponse({})
    if (pathname === '/api/secure-input/challenge') {
      assert.deepEqual(JSON.parse(call.init.body), { path: CAMPUS_CARD_PATH, method: 'POST', purpose: 'grant' })
      assert.equal(call.init.headers.cookie, `eit_session=${COOKIE_VALUE}`)
      return jsonResponse({ challenge: 'fake-challenge', public_key: publicKey })
    }
    if (pathname === CAMPUS_CARD_PATH) {
      assert.match(call.init.headers.authorization, /^EITCampus1 [A-Za-z0-9+/=]+$/)
      assert.ok(!call.init.headers.authorization.includes(ENVELOPE))
      assert.deepEqual(JSON.parse(call.init.body), { kind: 'schedule', query: '', day: DAY })
      return jsonResponse(scheduleCardPayload())
    }
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
  const settings = chatSettings()
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const options = {
    headers: { cookie: `eit_session=${COOKIE_VALUE}` },
    secrets: [COOKIE_VALUE, ENVELOPE],
    campusEnvelope: ENVELOPE,
    timeoutMs: settings.timeoutMs,
  }
  const info = await loadQueryInfo(client, baseResult(), { day: DAY }, options)
  assert.equal(info.infoCards.length, 1)
  assert.equal(info.infoCards[0].checkedAt, OBSERVED_ISO)
  assert.deepEqual(info.infoCards[0].events, [{ title: '课程A', start: '08:00', end: '09:35', location: 'A101' }])
  assert.deepEqual(mock.calls.map((call) => `${String(call.init.method || 'GET')} ${call.url.pathname}`), [
    'GET /api/calendar/events',
    'GET /api/chats/chat-1/task',
    'POST /api/secure-input/challenge',
    `POST ${CAMPUS_CARD_PATH}`,
  ])
  const surface = JSON.stringify(info)
  assert.ok(!surface.includes(COOKIE_VALUE))
  assert.ok(!surface.includes(ENVELOPE))
})

/**
 * 11) End-to-end: runChat passes no campusEnvelope, so the fallback issues the
 * read-only campus-card POST directly (challenge-free), never another send, and
 * the card reaches infoCards / presentation meta.
 */
test('runChat with an empty calendar uses the campus-card fallback without any challenge', async () => {
  const mock = mockFetch((call) => {
    const { pathname } = call.url
    if (pathname === '/api/chats') return jsonResponse({ id: 'chat-9', title: '新对话', updated: 0 })
    if (pathname.endsWith('/send')) return streamResponse([sseFrame('delta', '今天没有同步到课表。'), sseFrame('done', true)])
    if (pathname === '/api/chats/chat-9') return jsonResponse({ id: 'chat-9', actions: [] })
    if (pathname === '/api/calendar/events') return jsonResponse({ events: [{ source: 'personal', title: '牙医', start: '15:00' }] })
    if (pathname === '/api/chats/chat-9/task') return jsonResponse({})
    if (pathname === CAMPUS_CARD_PATH) {
      assert.equal(String(call.init.method), 'POST')
      assert.deepEqual(JSON.parse(call.init.body), { kind: 'schedule', query: '', day: DAY })
      assert.equal(call.init.headers.cookie, `eit_session=${COOKIE_VALUE}`)
      return jsonResponse(scheduleCardPayload({
        rows: [['课程A', '08:00–09:35', `A101 ${COOKIE_VALUE}`]],
      }))
    }
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
  const settings = chatSettings()
  const client = createNexusClient({ settings, fetchImpl: mock.fetchImpl })
  const result = await runChat(
    { settings, client, env: { [ENV_NAME]: COOKIE_VALUE } },
    { text: '查 3 月 5 日课表', day: DAY },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.infoCards, [{
    id: 'schedule-2026-03-05',
    kind: 'schedule',
    title: '课程安排',
    day: DAY,
    source: SCHEDULE_SOURCE,
    checkedAt: OBSERVED_ISO,
    events: [{ title: '课程A', start: '08:00', end: '09:35', location: 'A101 [redacted]' }],
  }])
  const routes = mock.calls.map((call) => `${String(call.init.method || 'GET')} ${call.url.pathname}`)
  assert.equal(routes.filter((route) => route.includes('/send')).length, 1, 'the fallback never re-sends the turn')
  assert.equal(routes.filter((route) => route.includes('/api/secure-input/challenge')).length, 0)
  assert.ok(routes.includes(`POST ${CAMPUS_CARD_PATH}`))
  const meta = chatPresentationMeta({ day: DAY }, result)
  assert.deepEqual(meta.infoCards, result.infoCards)
  assert.match(renderChat(result)[0].text, /已生成 1 张只读查询信息卡/)
  assert.ok(!JSON.stringify(result).includes(COOKIE_VALUE))
})

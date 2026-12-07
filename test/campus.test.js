import test from 'node:test'
import assert from 'node:assert/strict'

import { createCampusClient } from '../src/campus-client.js'
import { createLiveSettings, normalizeConfig } from '../src/config.js'
import { buildToolDefinitions } from '../src/tools/index.js'
import {
  CAMPUS_AVAILABILITY_TOOL_NAME,
  CAMPUS_SLOTS_TOOL_NAME,
  mapCampusAvailability,
  mapCampusSlots,
  normalizeClock,
  normalizeDay,
  renderCampusAvailability,
  renderCampusSlots,
  runCampusAvailability,
  runCampusSlots,
  validateCampusAvailabilityArguments,
  validateCampusSlotsArguments,
} from '../src/tools/campus.js'
import { hangingFetch, jsonResponse, mockFetch } from './support.js'

const CAMPUS_BASE = 'http://127.0.0.1:8790'
const NEXUS_BASE = 'https://nexus.test'
const LEAK = 'leaked-cookie-value'
const SCHOOL_SOURCE = 'https://booking.eitech.edu.cn/sbms/web/venue/space/index'

function campusSettings(overrides = {}) {
  return normalizeConfig({ baseUrl: NEXUS_BASE, ...overrides })
}

function campusClientWith(handler, overrides = {}) {
  const settings = campusSettings(overrides)
  const mock = mockFetch(handler)
  return { settings, campusClient: createCampusClient({ settings, fetchImpl: mock.fetchImpl }), mock }
}

function availabilityPayload(overrides = {}) {
  return {
    source: SCHOOL_SOURCE,
    sport: '羽毛球',
    day: '2026-12-08',
    checked_at: '2026-12-07T21:40:00+08:00',
    venues: ['羽毛球馆', '综合体育馆'],
    availability: [
      {
        venue: '羽毛球馆',
        grounds: ['1号场'],
        slots: [
          { court: 'A1', start: '18:00', end: '19:00', paid: true, price: '20元' },
          { court: 'A2', start: '19:00', end: '20:00', paid: false, price: '' },
        ],
        starts: ['18:00', '19:00'],
        paid_starts: ['18:00'],
      },
    ],
    without_slots: [{ venue: '羽毛球馆', grounds: ['2号场'], areas: ['B1', 'B2'] }],
    unverified: [{ venue: '羽毛球馆', ground: '3号场', reason: '校方未列出该场地名称。' }],
    nearby_starts: ['17:00'],
    nearby_availability: [
      {
        venue: '羽毛球馆',
        grounds: ['1号场'],
        slots: [{ court: 'A1', start: '17:00', end: '18:00', paid: false, price: '' }],
      },
    ],
    nearby_slots: [{ start: '17:00', end: '18:00' }],
    schedule_check: {
      status: 'clear',
      message: '与课表不冲突',
      source: 'https://eis.eitech.edu.cn/schedule',
      suggested_starts: ['08:00', '09:00', '19:00'],
    },
    cookie: `eit_session=${LEAK}`,
    internal_path: '/srv/private/campus.json',
    debug: { token: LEAK },
    extra: 'drop me',
    ...overrides,
  }
}

function slotsPayload(overrides = {}) {
  return {
    source: SCHOOL_SOURCE,
    date: '2026-12-08',
    dates: ['2026-12-08', '2026-12-09'],
    ground: '1号场',
    grounds: ['1号场', '2号场'],
    areas: ['A1', 'A2'],
    slots: [
      { court: 'A1', start: '18:00', end: '19:00', paid: false, price: '' },
      { court: 'A2', start: '19:00', end: '20:00', paid: true, price: '20元' },
    ],
    slot_count: 12,
    first_time: '08:00',
    cookie: `eit_session=${LEAK}`,
    internal_path: '/srv/private/calendar.json',
    ...overrides,
  }
}

test('availability is read through the campus identity and mapped onto a bounded whitelist', async () => {
  const { settings, campusClient, mock } = campusClientWith(() => jsonResponse(availabilityPayload()))
  const result = await runCampusAvailability({ settings, campusClient }, {
    sport: ' 羽毛球 ',
    day: '2026-12-08',
    start: '9:00',
    until: '24:00',
    venue: '羽毛球馆',
    location: '室内',
    ground: '1号场',
    court: 'A1',
    include_schedule: true,
  })

  assert.equal(mock.calls.length, 1)
  const url = mock.calls[0].url
  assert.equal(url.origin, CAMPUS_BASE)
  assert.equal(url.pathname, '/api/v1/venue/availability')
  assert.equal(url.searchParams.get('sport'), '羽毛球')
  assert.equal(url.searchParams.get('day'), '2026-12-08')
  assert.equal(url.searchParams.get('start'), '09:00')
  assert.equal(url.searchParams.get('until'), '24:00')
  assert.equal(url.searchParams.get('venue'), '羽毛球馆')
  assert.equal(url.searchParams.get('location'), '室内')
  assert.equal(url.searchParams.get('ground'), '1号场')
  assert.equal(url.searchParams.get('court'), 'A1')
  assert.equal(url.searchParams.get('include_schedule'), 'true')
  assert.equal(mock.calls[0].init.method, 'GET')
  assert.equal(mock.calls[0].init.headers['x-eit-client'], 'eit-campus-agent')
  assert.equal(Object.hasOwn(mock.calls[0].init.headers, 'cookie'), false)
  assert.equal(Object.hasOwn(mock.calls[0].init.headers, 'authorization'), false)
  assert.equal(mock.calls[0].init.redirect, 'error')

  assert.equal(result.ok, true)
  assert.equal(result.baseUrl, CAMPUS_BASE)
  assert.deepEqual(result.request, {
    sport: '羽毛球',
    day: '2026-12-08',
    start: '09:00',
    until: '24:00',
    venue: '羽毛球馆',
    location: '室内',
    ground: '1号场',
    court: 'A1',
    include_schedule: true,
  })
  assert.equal(result.source, SCHOOL_SOURCE)
  assert.equal(result.checked_at, '2026-12-07T21:40:00+08:00')
  assert.match(result.fetched_at, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(result.venues, ['羽毛球馆', '综合体育馆'])

  const group = result.availability[0]
  assert.equal(group.venue, '羽毛球馆')
  assert.deepEqual(group.grounds, ['1号场'])
  assert.deepEqual(group.starts, ['18:00', '19:00'])
  assert.deepEqual(group.paid_starts, ['18:00'])
  assert.deepEqual(group.slots, [
    { court: 'A1', start: '18:00', end: '19:00', paid: true, price: '20元' },
    { court: 'A2', start: '19:00', end: '20:00', paid: false, price: '' },
  ])
  assert.deepEqual(result.without_slots, [{ venue: '羽毛球馆', grounds: ['2号场'], areas: ['B1', 'B2'] }])
  assert.deepEqual(result.unverified, [{ venue: '羽毛球馆', ground: '3号场', reason: '校方未列出该场地名称。' }])
  assert.deepEqual(result.nearby, {
    starts: ['17:00'],
    availability: [
      {
        venue: '羽毛球馆',
        grounds: ['1号场'],
        slots: [{ court: 'A1', start: '17:00', end: '18:00', paid: false, price: '' }],
      },
    ],
    slots: [{ start: '17:00', end: '18:00' }],
  })
  assert.deepEqual(result.schedule_check, {
    status: 'clear',
    message: '与课表不冲突',
    source: 'https://eis.eitech.edu.cn/schedule',
    suggested_starts: ['08:00', '09:00', '19:00'],
  })

  const serialized = JSON.stringify(result)
  for (const leaked of [LEAK, '/srv/private', 'internal_path', 'debug', 'drop me', 'cookie']) {
    assert.doesNotMatch(serialized, new RegExp(leaked), leaked)
  }
})

test('the timetable check is requested by default and only an explicit false skips it', async () => {
  const { settings, campusClient, mock } = campusClientWith(() => jsonResponse(availabilityPayload()))
  await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })
  assert.equal(mock.calls[0].url.searchParams.get('include_schedule'), 'true')
  await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08', include_schedule: false })
  assert.equal(mock.calls[1].url.searchParams.get('include_schedule'), 'false')
})

test('availability bounds oversized school payloads and drops malformed entries', () => {
  const group = (n) => ({
    venue: `场馆${n}`,
    grounds: Array.from({ length: 40 }, (_, index) => `片区${index}`),
    areas: Array.from({ length: 40 }, (_, index) => `场地${index}`),
    slots: Array.from({ length: 300 }, (_, index) => ({
      court: `C${index}`,
      start: '18:00',
      end: '19:00',
      paid: false,
      price: '',
    })),
  })
  const result = mapCampusAvailability(
    {
      source: 'http://insecure.example/source',
      venues: Array.from({ length: 80 }, (_, index) => `馆${index}`),
      availability: [...Array.from({ length: 60 }, (_, index) => group(index)), null, 'nope', {}],
      without_slots: 'not-an-array',
      unverified: [{ venue: '羽毛球馆', reason: 'x'.repeat(900), code: 'NOT A SAFE CODE' }],
      schedule_check: { status: '', message: '未核对' },
      cookie: `eit_session=${LEAK}`,
    },
    validateCampusAvailabilityArguments({ sport: '羽毛球', day: '2026-12-08' }),
    { baseUrl: CAMPUS_BASE, fetchedAt: '2026-12-07T00:00:00.000Z' },
  )
  assert.equal(result.venues.length, 50)
  assert.equal(result.availability.length, 50)
  assert.equal(result.availability[0].slots.length, 256)
  assert.equal(result.availability[0].grounds.length, 32)
  assert.equal(result.availability[0].areas.length, 32)
  assert.deepEqual(result.without_slots, [])
  assert.equal(result.unverified[0].reason.length, 300)
  assert.equal(Object.hasOwn(result.unverified[0], 'code'), false)
  assert.deepEqual(result.schedule_check, { status: 'unavailable', message: '未核对' })
  assert.equal(Object.hasOwn(result, 'source'), false)
  assert.equal(Object.hasOwn(result, 'checked_at'), false)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(LEAK))
})

test('an empty nearby block and an absent schedule check are omitted, not invented', () => {
  const request = validateCampusAvailabilityArguments({ sport: '羽毛球', day: '2026-12-08' })
  const result = mapCampusAvailability(
    {
      source: SCHOOL_SOURCE,
      day: '2026-12-08',
      nearby_starts: [],
      nearby_availability: [],
      nearby_slots: [],
    },
    request,
    { baseUrl: CAMPUS_BASE, fetchedAt: '2026-12-07T00:00:00.000Z' },
  )
  assert.equal(Object.hasOwn(result, 'nearby'), false)
  assert.equal(Object.hasOwn(result, 'schedule_check'), false)
  assert.equal(result.source, SCHOOL_SOURCE)
})

test('slots is read from the venue calendar and mapped onto a bounded whitelist', async () => {
  const { settings, campusClient, mock } = campusClientWith(() => jsonResponse(slotsPayload()))
  const result = await runCampusSlots({ settings, campusClient }, {
    venue: ' 羽毛球馆 ',
    day: '2026-12-08',
    ground: '1号场',
  })

  assert.equal(mock.calls.length, 1)
  const url = mock.calls[0].url
  assert.equal(url.origin, CAMPUS_BASE)
  assert.equal(url.pathname, '/api/v1/venue/slots')
  assert.equal(url.searchParams.get('venue'), '羽毛球馆')
  assert.equal(url.searchParams.get('day'), '2026-12-08')
  assert.equal(url.searchParams.get('ground'), '1号场')
  assert.equal(mock.calls[0].init.headers['x-eit-client'], 'eit-campus-agent')
  assert.equal(Object.hasOwn(mock.calls[0].init.headers, 'cookie'), false)

  assert.equal(result.ok, true)
  assert.equal(result.baseUrl, CAMPUS_BASE)
  assert.deepEqual(result.request, { venue: '羽毛球馆', day: '2026-12-08', ground: '1号场' })
  assert.equal(result.source, SCHOOL_SOURCE)
  assert.equal(result.date, '2026-12-08')
  assert.deepEqual(result.dates, ['2026-12-08', '2026-12-09'])
  assert.equal(result.ground, '1号场')
  assert.deepEqual(result.grounds, ['1号场', '2号场'])
  assert.deepEqual(result.areas, ['A1', 'A2'])
  assert.deepEqual(result.slots, [
    { court: 'A1', start: '18:00', end: '19:00', paid: false, price: '' },
    { court: 'A2', start: '19:00', end: '20:00', paid: true, price: '20元' },
  ])
  assert.equal(result.slot_count, 12)
  assert.equal(result.first_time, '08:00')
  const serialized = JSON.stringify(result)
  for (const leaked of [LEAK, '/srv/private', 'internal_path', 'cookie']) {
    assert.doesNotMatch(serialized, new RegExp(leaked), leaked)
  }
})

test('slots omits the optional day and bounds the calendar payload', async () => {
  const { settings, campusClient, mock } = campusClientWith(() =>
    jsonResponse(slotsPayload({ dates: Array.from({ length: 60 }, (_, index) => `2026-12-${index + 1}`), slot_count: 99999 })),
  )
  const result = await runCampusSlots({ settings, campusClient }, { venue: '羽毛球馆' })
  assert.equal(mock.calls[0].url.searchParams.get('day'), null)
  assert.equal(mock.calls[0].url.searchParams.get('ground'), null)
  assert.deepEqual(result.request, { venue: '羽毛球馆', day: '', ground: '' })
  assert.equal(result.dates.length, 31)
  assert.equal(result.slot_count, 10000)
})

test('availability argument validation enforces real dates, clocks, lengths, and ranges', () => {
  const rejects = (bad) =>
    assert.throws(
      () => validateCampusAvailabilityArguments(bad),
      (error) => {
        assert.equal(error.code, 'invalid_arguments', JSON.stringify(bad))
        return true
      },
      JSON.stringify(bad),
    )
  for (const bad of [
    undefined,
    null,
    [],
    {},
    { day: '2026-12-08' },
    { sport: '   ', day: '2026-12-08' },
    { sport: 'x'.repeat(51), day: '2026-12-08' },
    { sport: '羽毛球' },
    { sport: '羽毛球', day: '2026-02-30' },
    { sport: '羽毛球', day: '2026-13-01' },
    { sport: '羽毛球', day: '1999-12-31' },
    { sport: '羽毛球', day: '2101-01-01' },
    { sport: '羽毛球', day: '2026-1-1' },
    { sport: '羽毛球', day: '2026-12-08', start: '25:00' },
    { sport: '羽毛球', day: '2026-12-08', start: '9:60' },
    { sport: '羽毛球', day: '2026-12-08', until: '24:01' },
    { sport: '羽毛球', day: '2026-12-08', start: '19:00', until: '19:00' },
    { sport: '羽毛球', day: '2026-12-08', start: '19:00', until: '18:00' },
    { sport: '羽毛球', day: '2026-12-08', location: '走廊' },
    { sport: '羽毛球', day: '2026-12-08', venue: 'x'.repeat(101) },
    { sport: '羽毛球', day: '2026-12-08', ground: 'x'.repeat(101) },
    { sport: '羽毛球', day: '2026-12-08', court: 'x'.repeat(101) },
    { sport: '羽毛球', day: '2026-12-08', include_schedule: 'yes' },
  ]) {
    rejects(bad)
  }

  assert.deepEqual(validateCampusAvailabilityArguments({ sport: ' 羽毛球 ', day: '2026-12-08', start: '9:05' }), {
    sport: '羽毛球',
    day: '2026-12-08',
    start: '09:05',
    until: '',
    venue: '',
    location: '',
    ground: '',
    court: '',
    include_schedule: true,
  })
  assert.equal(normalizeDay('2026-12-08'), '2026-12-08')
  assert.equal(normalizeClock('24:00', 'until', { allowEndOfDay: true }), '24:00')
})

test('slots argument validation requires a venue and validates optional fields', () => {
  const rejects = (bad) =>
    assert.throws(
      () => validateCampusSlotsArguments(bad),
      (error) => {
        assert.equal(error.code, 'invalid_arguments', JSON.stringify(bad))
        return true
      },
      JSON.stringify(bad),
    )
  for (const bad of [
    undefined,
    null,
    {},
    { venue: '   ' },
    { venue: 'x'.repeat(101) },
    { venue: '羽毛球馆', day: '2026-02-30' },
    { venue: '羽毛球馆', day: 'not-a-day' },
    { venue: '羽毛球馆', ground: 'x'.repeat(101) },
  ]) {
    rejects(bad)
  }
  assert.deepEqual(validateCampusSlotsArguments({ venue: ' 羽毛球馆 ' }), {
    venue: '羽毛球馆',
    day: '',
    ground: '',
  })
  assert.deepEqual(validateCampusSlotsArguments({ venue: '羽毛球馆', day: '' }), {
    venue: '羽毛球馆',
    day: '',
    ground: '',
  })
  assert.deepEqual(validateCampusSlotsArguments({ venue: '羽毛球馆', day: '2026-12-08', ground: '1号场' }), {
    venue: '羽毛球馆',
    day: '2026-12-08',
    ground: '1号场',
  })
})

test('an HTTP error becomes a bounded, redacted failure with exactly one request', async () => {
  const { settings, campusClient, mock } = campusClientWith(() =>
    jsonResponse({ code: 'backend_error', error: `eit_session=${LEAK} 后端失败 ${'z'.repeat(800)}` }, { status: 502 }),
  )
  const result = await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })

  assert.equal(mock.calls.length, 1)
  assert.equal(result.ok, false)
  assert.deepEqual(result.availability, [])
  assert.deepEqual(result.without_slots, [])
  assert.deepEqual(result.unverified, [])
  assert.equal(result.error.code, 'service_unavailable')
  assert.equal(result.error.status, 502)
  assert.ok(result.error.message.length <= 320)
  assert.match(result.error.message, /502/)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(LEAK))

  const rendered = renderCampusAvailability(result)
  assert.match(rendered[0].text, /查询失败/)
  assert.match(rendered[0].text, /不会自动重试/)
  assert.doesNotMatch(rendered[0].text, new RegExp(LEAK))
})

test('an unreachable local campus service is a clear, non-retried error', async () => {
  const { settings, campusClient, mock } = campusClientWith(() => {
    const error = new TypeError('fetch failed')
    error.cause = { code: 'ECONNREFUSED' }
    throw error
  })
  const result = await runCampusSlots({ settings, campusClient }, { venue: '羽毛球馆', day: '2026-12-08' })

  assert.equal(mock.calls.length, 1)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'campus_unreachable')
  assert.match(result.error.message, new RegExp(CAMPUS_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(result.error.message, /ECONNREFUSED/)
  assert.match(result.error.message, /不会自动重试/)
})

test('a timeout is reported once, without a retry', async () => {
  const hanging = hangingFetch()
  const settings = campusSettings({ timeoutMs: 25 })
  const campusClient = createCampusClient({ settings, fetchImpl: hanging.fetchImpl })
  const result = await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })
  assert.equal(hanging.calls.length, 1)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.match(result.error.message, /25 毫秒/)
  assert.match(result.error.message, /未自动重试/)
})

test('an already-aborted signal makes no request, and a mid-flight abort rejects as aborted', async () => {
  const { settings, campusClient, mock } = campusClientWith(() => jsonResponse(availabilityPayload()))
  const pre = new AbortController()
  pre.abort()
  await assert.rejects(
    runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' }, { signal: pre.signal }),
    (error) => {
      assert.equal(error.code, 'aborted')
      return true
    },
  )
  assert.equal(mock.calls.length, 0)

  const hanging = hangingFetch()
  const slow = createCampusClient({ settings: campusSettings({ timeoutMs: 60000 }), fetchImpl: hanging.fetchImpl })
  const controller = new AbortController()
  const pending = runCampusAvailability(
    { settings: campusSettings({ timeoutMs: 60000 }), campusClient: slow },
    { sport: '羽毛球', day: '2026-12-08' },
    { signal: controller.signal },
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'aborted')
    return true
  })
  assert.equal(hanging.calls.length, 1)
})

test('a non-object payload is an invalid response, not a silent success', async () => {
  const { settings, campusClient } = campusClientWith(() => jsonResponse([1, 2, 3]))
  const result = await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'invalid_response')
})

test('availability render is Chinese, cites source and times, and marks the data untrusted', async () => {
  const { settings, campusClient } = campusClientWith(() => jsonResponse(availabilityPayload()))
  const result = await runCampusAvailability({ settings, campusClient }, {
    sport: '羽毛球',
    day: '2026-12-08',
    start: '18:00',
    until: '20:00',
    include_schedule: true,
  })
  const [{ type, text }] = renderCampusAvailability(result)
  assert.equal(type, 'text')
  assert.match(text, /EIT 校园场馆可约查询 · 羽毛球 · 2026-12-08 18:00-20:00/)
  assert.match(text, /来源：https:\/\/booking\.eitech\.edu\.cn/)
  assert.match(text, /学校检查时间：2026-12-07T21:40:00\+08:00/)
  assert.match(text, /插件获取时间（UTC）：/)
  assert.match(text, /不可信/)
  assert.match(text, /预约必须由用户在校方系统确认/)
  assert.match(text, /可约场地/)
  assert.match(text, /A1 18:00-19:00（20元）；A2 19:00-20:00/)
  assert.match(text, /无可约时段/)
  assert.match(text, /未核实/)
  assert.match(text, /邻近时段/)
  assert.match(text, /课表核对：clear · 与课表不冲突/)
  assert.match(text, /无课且可约的开始时间：08:00、09:00、19:00/)
  assert.ok(text.length <= 4000)
  assert.doesNotMatch(text, new RegExp(LEAK))
})

test('a full day of hourly slots renders as one time range instead of a truncated list', async () => {
  const day = Array.from({ length: 14 }, (_, index) => ({
    court: '1号',
    start: `${String(8 + index).padStart(2, '0')}:00`,
    end: `${String(9 + index).padStart(2, '0')}:00`,
    paid: false,
    price: '',
  }))
  const { settings, campusClient } = campusClientWith(() =>
    jsonResponse(
      availabilityPayload({
        availability: [{ venue: '室内羽毛球', ground: '1号室内羽毛球场', slots: day }],
      }),
    ),
  )
  const result = await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })
  const [{ text }] = renderCampusAvailability(result)
  assert.match(text, /1号 08:00-22:00/)
  assert.doesNotMatch(text, /等 14 段/)
})

test('slots render is Chinese, cites source and times, and marks the data untrusted', async () => {
  const { settings, campusClient } = campusClientWith(() => jsonResponse(slotsPayload()))
  const result = await runCampusSlots({ settings, campusClient }, { venue: '羽毛球馆', day: '2026-12-08' })
  const [{ type, text }] = renderCampusSlots(result)
  assert.equal(type, 'text')
  assert.match(text, /EIT 校园场馆时段 · 羽毛球馆 · 2026-12-08/)
  assert.match(text, /来源：https:\/\/booking\.eitech\.edu\.cn/)
  assert.match(text, /不可信/)
  assert.match(text, /空闲时段（2 段）/)
  assert.match(text, /18:00-19:00 · A1/)
  assert.match(text, /可选日期/)
  assert.match(text, /时段总数：12/)
  assert.match(text, /最早可约：08:00/)
  assert.ok(text.length <= 4000)
})

test('campusApiUrl is read live, so changing it needs no client rebuild or fiber restart', async () => {
  const mock = mockFetch(() => jsonResponse(availabilityPayload()))
  let campusApiUrl = 'http://127.0.0.1:8790'
  const settings = createLiveSettings({
    baseUrl: NEXUS_BASE,
    campusApiUrl: { get: () => campusApiUrl },
    timeoutMs: 5000,
  })
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  assert.equal(campusClient.baseUrl, 'http://127.0.0.1:8790')
  await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })
  campusApiUrl = 'http://127.0.0.1:8791'
  assert.equal(campusClient.baseUrl, 'http://127.0.0.1:8791')
  await runCampusAvailability({ settings, campusClient }, { sport: '羽毛球', day: '2026-12-08' })
  assert.equal(mock.calls[0].url.origin, 'http://127.0.0.1:8790')
  assert.equal(mock.calls[1].url.origin, 'http://127.0.0.1:8791')
})

test('the campus tools are read-only, concurrency-safe, and advertise explicit object schemas', () => {
  const settings = campusSettings()
  const mock = mockFetch(() => jsonResponse({}))
  const campusClient = createCampusClient({ settings, fetchImpl: mock.fetchImpl })
  const nexusClient = { bootstrap: async () => ({}), indexStatus: async () => ({}) }
  const definitions = buildToolDefinitions({ settings, client: nexusClient, campusClient })
  const byName = Object.fromEntries(definitions.map((tool) => [tool.name, tool]))

  const availability = byName[CAMPUS_AVAILABILITY_TOOL_NAME]
  const slots = byName[CAMPUS_SLOTS_TOOL_NAME]
  assert.ok(availability, 'availability tool')
  assert.ok(slots, 'slots tool')

  assert.equal(availability.isConcurrencySafe(), true)
  assert.equal(slots.isConcurrencySafe(), true)
  for (const tool of [availability, slots]) {
    assert.equal(typeof tool.isConcurrencySafe, 'function')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(tool.output.schema.additionalProperties, false)
    assert.equal(typeof tool.output.render, 'function')
    assert.ok(tool.timeoutMs > 0)
  }

  assert.deepEqual(availability.parameters.required, ['sport', 'day'])
  assert.deepEqual(availability.parameters.properties.location.enum, ['室内', '室外'])
  assert.deepEqual(availability.parameters.properties.include_schedule.type, 'boolean')
  assert.deepEqual(slots.parameters.required, ['venue'])
  assert.ok(availability.output.schema.properties.availability.items)
  assert.ok(availability.output.schema.properties.schedule_check)
  assert.ok(availability.output.schema.properties.nearby)
  assert.ok(slots.output.schema.properties.slots)
  for (const field of ['source', 'checked_at', 'fetched_at']) {
    assert.ok(availability.output.schema.properties[field], field)
  }
})

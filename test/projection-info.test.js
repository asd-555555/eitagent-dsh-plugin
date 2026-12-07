/** Read-only `infoCards` projection: seed, replace/preserve, bounds, replay. */
import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeBookingEnvelope } from '../src/booking-contract.js'
import {
  bookingCheckpointRow,
  bookingEvent,
  bookingInfoCardSchema,
  bookingProjectionDefinition as definition,
  bookingViewOf,
  foldBookingEvents,
  restoreBookingState,
  scanBookingEvents,
} from '../src/projection.js'

const CHAT = 'chat-info-1'
const DAY = '2026-12-06'

/** One booking card, as `presentationMeta.cards` carries it. */
function bookingCard(overrides = {}) {
  return { id: 'a1', kind: 'booking', status: 'pending', summary: '篮球馆 3 号场地', ...overrides }
}

/** A `schedule` info card in the shape Nexus' query-info builder emits. */
function scheduleCard(overrides = {}) {
  return {
    id: `schedule-${DAY}`,
    kind: 'schedule',
    title: '课程安排',
    day: DAY,
    source: 'https://eis.eitech.edu.cn/home/#/schedule',
    events: [
      { title: '高等数学', start: '08:00', end: '09:35', location: 'A-101' },
      { title: '大学物理', start: '10:00', end: '11:35' },
    ],
    ...overrides,
  }
}

/** A `venue_availability` info card. */
function venueCard(overrides = {}) {
  return {
    id: 'venue-ref-1',
    kind: 'venue_availability',
    title: '篮球 · 可约时段',
    day: DAY,
    source: 'https://eis.eitech.edu.cn/home/#/venue',
    checkedAt: '2026-12-06T12:00:00+08:00',
    groups: [
      {
        venue: '体育馆',
        ground: '1 号场',
        slots: [
          { court: '3 号', start: '18:00', end: '19:00', paid: false },
          { start: '19:00', end: '20:00', paid: true, price: '20 元' },
        ],
      },
    ],
    notices: ['室内场馆需提前 15 分钟到场。'],
    ...overrides,
  }
}

/** A `query_summary` info card (no structured evidence). */
function summaryCard(overrides = {}) {
  return {
    id: `summary-${DAY}`,
    kind: 'query_summary',
    title: '查询摘要（未获得结构化回执）',
    day: DAY,
    source: '',
    summary: '今天 18:00 后篮球馆有空场，具体以校方记录为准。',
    events: [],
    groups: [],
    notices: ['以下内容由 Nexus 原回答转述，未作为精确课程表或场地数据核对。'],
    ...overrides,
  }
}

/** A `tool/result` from `eit_nexus_chat`; `infoCards` is omitted when undefined. */
function seedEvent(seq, cards, infoCards, options = {}) {
  const meta = options.meta !== undefined
    ? options.meta
    : { v: 1, chatId: options.chatId ?? CHAT, cards }
  if (options.meta === undefined && infoCards !== undefined) meta.infoCards = infoCards
  const callId = `call-${seq}`
  return bookingEvent(seq, 'tool/result', {
    turn: 0,
    step: 1,
    message: {
      role: 'tool',
      id: `msg-${seq}`,
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: 'ok' }],
      isError: options.isError === true,
      name: options.toolName ?? 'eit_nexus_chat',
    },
    meta,
  }, { surfaceOp: 'append', sourceEventSeqs: [] })
}

function runEvent(seq, commandId, args) {
  return bookingEvent(seq, 'command/run', { commandId, name: 'eit-booking', args, source: { kind: 'user' } })
}

function doneEvent(seq, commandId, envelope, kind = 'success') {
  const data = { commandId, kind }
  if (envelope !== undefined) data.text = encodeBookingEnvelope(envelope)
  return bookingEvent(seq, 'command/done', data)
}

function envelope(op, fields = {}) {
  return { v: 1, op, chatId: CHAT, userText: '', sent: 'yes', ...fields }
}

/** Fold `more` events on top of an existing state. */
function then(state, events) {
  return foldBookingEvents(events, { state })
}

test('an info-card seed writes only infoCards: no action, overlay or command', () => {
  const state = foldBookingEvents([
    seedEvent(0, [], [scheduleCard(), venueCard(), summaryCard()]),
  ])
  const chat = state.chats[CHAT]
  assert.equal(chat.infoCards.length, 3)
  assert.deepEqual(chat.infoCards[0], scheduleCard())
  assert.deepEqual(chat.infoCards[1], venueCard())
  assert.deepEqual(chat.infoCards[2], {
    id: `summary-${DAY}`,
    kind: 'query_summary',
    title: '查询摘要（未获得结构化回执）',
    day: DAY,
    summary: '今天 18:00 后篮球馆有空场，具体以校方记录为准。',
    events: [],
    groups: [],
    notices: ['以下内容由 Nexus 原回答转述，未作为精确课程表或场地数据核对。'],
  })
  assert.deepEqual(chat.actions, [], 'an info card never becomes a booking action')
  assert.deepEqual(chat.overlays, {}, 'an info card never becomes a clickable overlay')
  assert.deepEqual(state.commands, {}, 'an info card never writes a manual command')
  assert.doesNotThrow(() => definition.stateSchema.parse(state))
  assert.deepEqual(bookingViewOf(state), state.view)
})

test('a seed carrying only info cards still creates the chat', () => {
  const noCards = foldBookingEvents([
    seedEvent(0, undefined, [venueCard()], { meta: { v: 1, chatId: CHAT, infoCards: [venueCard()] } }),
  ])
  assert.deepEqual(noCards.chats[CHAT].actions, [])
  assert.equal(noCards.chats[CHAT].infoCards.length, 1)
  assert.deepEqual(noCards.chats[CHAT].overlays, {})

  const emptyCards = foldBookingEvents([seedEvent(0, [], [scheduleCard()])])
  assert.equal(emptyCards.chats[CHAT].infoCards[0].kind, 'schedule')

  // neither booking cards nor info cards: still no chat
  assert.equal(foldBookingEvents([seedEvent(0, [])]).chats[CHAT], undefined)
})

test('a later seed replaces info cards, an absent field keeps them', () => {
  const seeded = foldBookingEvents([seedEvent(0, [bookingCard()], [scheduleCard()])])
  assert.deepEqual(seeded.chats[CHAT].infoCards.map((c) => c.kind), ['schedule'])

  // a new seed for the same chat replaces the whole array
  const replaced = then(seeded, [seedEvent(1, [], [venueCard(), summaryCard()])])
  assert.deepEqual(replaced.chats[CHAT].infoCards.map((c) => c.kind), ['venue_availability', 'query_summary'])
  assert.equal(replaced.chats[CHAT].actions[0].id, 'a1', 'booking cards keep merging by id')

  // a seed without the field (and no new cards) keeps the old value untouched
  const untouched = then(replaced, [seedEvent(2, [])])
  assert.equal(untouched, replaced, 'nothing visible moved')
  assert.equal(untouched.chats[CHAT].infoCards, replaced.chats[CHAT].infoCards)

  // an explicitly empty array is a real replacement
  const cleared = then(replaced, [seedEvent(3, [], [])])
  assert.deepEqual(cleared.chats[CHAT].infoCards, [])
  assert.notEqual(cleared, replaced)

  // a malformed infoCards field is not "provided": the old cards survive
  const malformed = then(replaced, [seedEvent(4, [], undefined, {
    meta: { v: 1, chatId: CHAT, cards: [], infoCards: 'nope' },
  })])
  assert.deepEqual(malformed.chats[CHAT].infoCards, replaced.chats[CHAT].infoCards)
})

test('an authoritative refresh replaces actions but never clears info cards', () => {
  const seeded = foldBookingEvents([seedEvent(0, [bookingCard()], [scheduleCard(), venueCard()])])
  const cards = seeded.chats[CHAT].infoCards
  const state = then(seeded, [
    runEvent(1, 'cmd-r', ' refresh chat-info-1'),
    doneEvent(2, 'cmd-r', envelope('refresh', {
      actions: [bookingCard({ status: 'done' })],
      inFlight: [],
    })),
  ])
  const chat = state.chats[CHAT]
  assert.equal(chat.actions[0].status, 'done')
  assert.equal(chat.infoCards, cards, 'the refresh keeps the very same info-card array')
  assert.deepEqual(chat.overlays, {})
})

test('info-card text is bounded, control-stripped, secret-redacted and URL-checked', () => {
  const hostile = scheduleCard({
    id: 'schedule-x',
    title: `课\u0000程\u0007\u0085表 ${'长'.repeat(500)}`,
    day: 'd'.repeat(100),
    source: 'javascript:alert(1)',
    events: [{ title: `事\u001b件 ${'e'.repeat(500)} Cookie: eit_session=leakvalue123456`, start: '08:00', end: '', location: 'l'.repeat(300) }],
    notices: Array.from({ length: 20 }, () => `通\u0007知 ${'n'.repeat(500)}`),
  })
  const state = foldBookingEvents([seedEvent(0, [], [
    hostile,
    venueCard({
      id: 'venue-leak',
      title: `馆 ${'v'.repeat(300)}`,
      checkedAt: 'c'.repeat(200),
      source: '',
      groups: [
        {
          venue: `馆 ${'v'.repeat(300)}`,
          ground: `g ${'g'.repeat(300)}`,
          slots: [{ court: `c ${'c'.repeat(300)}`, start: '18:00', end: '19:00', paid: 'yes', price: 'p'.repeat(100) }],
        },
        { venue: '', ground: '丢掉', slots: [{ start: '18:00', end: '19:00', paid: false }] },
      ],
      notices: [],
    }),
    summaryCard({ summary: '摘'.repeat(5000) }),
  ], { chatId: CHAT })])

  const chat = state.chats[CHAT]
  const [schedule, venue, summary] = chat.infoCards
  assert.equal(schedule.title.length, 160)
  assert.equal(schedule.day.length, 40)
  assert.equal(schedule.source, undefined, 'only http(s) URLs survive')
  assert.equal(schedule.events[0].title.length, 160)
  assert.equal(schedule.events[0].location.length, 120)
  assert.equal(schedule.events[0].end, '')
  assert.equal(schedule.notices.length, 8)
  assert.equal(schedule.notices[0].length, 300)
  assert.match(schedule.notices[0], /…$/)

  assert.equal(venue.title.length, 160)
  assert.equal(venue.checkedAt.length, 80)
  assert.equal(venue.source, undefined)
  assert.equal(venue.groups.length, 1, 'a group without a venue is dropped')
  assert.equal(venue.groups[0].venue.length, 160)
  assert.equal(venue.groups[0].ground.length, 120)
  assert.equal(venue.groups[0].slots[0].court.length, 100)
  assert.equal(venue.groups[0].slots[0].paid, false, 'paid is boolean, never coerced')
  assert.equal(venue.groups[0].slots[0].price.length, 40)
  assert.equal(venue.notices, undefined)

  assert.equal(summary.summary.length, 3000)
  assert.match(summary.summary, /…$/)
  assert.deepEqual(summary.events, [])
  assert.deepEqual(summary.groups, [])

  const dumped = JSON.stringify(state)
  for (const value of [schedule.title, schedule.events[0].title, schedule.notices[0], venue.groups[0].venue]) {
    assert.ok(!/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/.test(value), 'no control characters persist')
  }
  assert.ok(!dumped.includes('leakvalue123456'), 'a credential echo never persists')
  assert.ok(!/eit_session\s*=/i.test(dumped))
  assert.doesNotThrow(() => definition.stateSchema.parse(state))
})

test('info-card arrays and card count are capped, unusable cards are dropped', () => {
  const events = Array.from({ length: 40 }, (_, i) => ({
    title: `课 ${i}`, start: '08:00', end: '09:00', location: 'A',
  }))
  const groups = Array.from({ length: 20 }, (_, i) => ({
    venue: `馆 ${i}`,
    ground: '场',
    slots: Array.from({ length: 40 }, () => ({ start: '18:00', end: '19:00', paid: false })),
  }))
  const cards = Array.from({ length: 6 }, (_, i) => scheduleCard({ id: `schedule-${i}`, events }))
  const state = foldBookingEvents([seedEvent(0, [], [
    ...cards,
    venueCard({ id: 'venue-capped', groups }),
    { id: 'no-kind', title: 'x', day: DAY },
    { id: 'weather-1', kind: 'weather', title: 'x', day: DAY },
    { id: 'bad id!', kind: 'schedule', title: 'x', day: DAY },
    { id: 'no-title', kind: 'schedule', day: DAY },
    { id: 'no-summary', kind: 'query_summary', title: 'x', day: DAY },
    null,
    'nope',
    7,
  ])])

  const chat = state.chats[CHAT]
  assert.equal(chat.infoCards.length, 4, 'at most four info cards survive')
  assert.deepEqual(chat.infoCards.map((c) => c.id), ['schedule-0', 'schedule-1', 'schedule-2', 'schedule-3'])
  assert.equal(chat.infoCards[0].events.length, 24)

  const capped = then(state, [seedEvent(1, [], [venueCard({ id: 'venue-capped', groups })])])
  const venue = capped.chats[CHAT].infoCards[0]
  assert.equal(venue.groups.length, 16)
  assert.equal(venue.groups[0].slots.length, 32)
  assert.doesNotThrow(() => definition.stateSchema.parse(capped))
})

test('the info-card schema is strict and bounded', () => {
  const card = scheduleCard()
  assert.doesNotThrow(() => bookingInfoCardSchema.parse(card))
  assert.throws(() => bookingInfoCardSchema.parse({ ...card, extra: 1 }), /extra/)
  assert.throws(() => bookingInfoCardSchema.parse({ ...card, kind: 'weather' }), /kind/)
  assert.throws(() => bookingInfoCardSchema.parse({ ...card, id: '' }), /id/)
  assert.throws(() => bookingInfoCardSchema.parse({
    ...card,
    notices: Array.from({ length: 9 }, (_, i) => `n${i}`),
  }), /notices/)
  assert.throws(() => bookingInfoCardSchema.parse({
    ...card,
    events: Array.from({ length: 25 }, () => ({ title: 't', start: '08:00', end: '09:00' })),
  }), /events/)
  assert.throws(() => bookingInfoCardSchema.parse({
    ...venueCard(),
    groups: [{ venue: '馆', ground: '', slots: [{ start: '18:00', end: '19:00', paid: 'yes' }] }],
  }), /paid/)
})

test('an identical re-seed keeps the state, chat and info-card references', () => {
  const steps = scanBookingEvents([
    seedEvent(0, [bookingCard()], [scheduleCard()]),
    seedEvent(1, [bookingCard()], [scheduleCard()]),
    bookingEvent(2, 'turn/end', { turn: 0, reason: 'success' }),
    seedEvent(3, [], [venueCard()]),
    seedEvent(4, [], [venueCard()]),
  ])
  const [, seeded, reseeded, idle, venue, reVenue] = steps
  assert.equal(seeded, reseeded, 'the same seed republishes nothing')
  assert.equal(seeded.view, reseeded.view)
  assert.equal(reseeded, idle, 'an unrelated event keeps the reference')
  assert.notEqual(venue.chats[CHAT].infoCards, seeded.chats[CHAT].infoCards,
    'a different info-card set does move the state')
  assert.equal(reVenue.chats[CHAT].infoCards, venue.chats[CHAT].infoCards)
  assert.notEqual(venue, seeded)
})

test('replay, split replay and checkpoint restore all agree with info cards', () => {
  const events = [
    seedEvent(0, [bookingCard()], [scheduleCard()]),
    seedEvent(1, [], [venueCard(), summaryCard()]),
    runEvent(2, 'cmd-r', ' refresh chat-info-1'),
    doneEvent(3, 'cmd-r', envelope('refresh', {
      actions: [bookingCard({ status: 'done' })],
      inFlight: [],
    })),
    seedEvent(4, [], [venueCard({ notices: ['更新后的说明。'] })]),
    seedEvent(5, []),
    runEvent(6, 'cmd-k', ' keep chat-info-1 a1'),
    doneEvent(7, 'cmd-k', envelope('keep', { userText: '已保留（仅本机记录）。' })),
  ]
  const full = foldBookingEvents(events)
  assert.deepEqual(full.chats[CHAT].infoCards, [venueCard({ notices: ['更新后的说明。'] })])
  assert.doesNotThrow(() => definition.stateSchema.parse(full))
  assert.deepEqual(bookingViewOf(full), full.view)

  for (let cut = 1; cut < events.length; cut++) {
    const half = foldBookingEvents(events.slice(0, cut))
    assert.deepEqual(then(half, events.slice(cut)).view, full.view, `split at ${cut}`)
  }

  for (let cut = 0; cut < events.length; cut++) {
    const row = bookingCheckpointRow(foldBookingEvents(events.slice(0, cut + 1)), cut)
    const restored = restoreBookingState(row, events.slice(cut + 1), cut + 1)
    assert.deepEqual(restored.view, full.view, `restore from seq ${cut}`)
    assert.deepEqual(definition.stateSchema.parse(restored), restored)
    assert.deepEqual(definition.wire.viewSchema.parse(definition.wire.view(restored)), restored.view)
  }

  // a legacy row without the field still parses: infoCards defaults to []
  const legacy = structuredClone(full)
  delete legacy.chats[CHAT].infoCards
  assert.doesNotThrow(() => definition.stateSchema.parse(legacy))
  assert.deepEqual(definition.stateSchema.parse(legacy).chats[CHAT].infoCards, [])

  // re-seeding the same cards after a restore keeps the state reference
  const restoredRow = bookingCheckpointRow(full, events.length - 1)
  const restored = restoreBookingState(restoredRow, [], events.length)
  assert.equal(then(restored, [seedEvent(8, [], [venueCard({ notices: ['更新后的说明。'] })])]), restored)
})

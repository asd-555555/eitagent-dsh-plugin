/** `eit-booking` projection fold: seed, command lifecycle, bounds, replay equivalence. */
import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeBookingEnvelope } from '../src/booking-contract.js'
import {
  bookingCheckpointRow,
  bookingEvent,
  bookingProjectionDefinition as definition,
  bookingViewOf,
  foldBookingEvents,
  restoreBookingState,
  scanBookingEvents,
} from '../src/projection.js'

const CHAT = 'chat-1'

/** One sports booking card, as `presentationMeta` carries it. */
function card(overrides = {}) {
  return {
    id: 'a1',
    kind: 'booking',
    status: 'pending',
    summary: '篮球馆 3 号场地\n2026-12-06 18:00-19:00',
    expires: 1_767_000_000,
    turn_id: 42,
    schedule_check: { status: 'clear', message: '已核对课表' },
    ...overrides,
  }
}

/** A `tool/result` from `eit_nexus_chat` carrying the bounded card seed. */
function seedEvent(seq, cards, options = {}) {
  const meta = options.meta !== undefined
    ? options.meta
    : { v: 1, chatId: options.chatId ?? CHAT, cards }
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

/** A `command/run`; `args` keeps the leading separator whitespace the runtime logs. */
function runEvent(seq, commandId, args, name = 'eit-booking') {
  return bookingEvent(seq, 'command/run', { commandId, name, args, source: { kind: 'user' } })
}

/** A `command/done` whose text is an envelope object, a raw string, or absent. */
function doneEvent(seq, commandId, envelope, kind = 'success') {
  const data = { commandId, kind }
  if (envelope !== undefined) {
    data.text = typeof envelope === 'string' ? envelope : encodeBookingEnvelope(envelope)
  }
  return bookingEvent(seq, 'command/done', data)
}

/** A settled command for one op, with the fields the envelope contract needs. */
function envelope(op, fields = {}) {
  return { v: 1, op, chatId: CHAT, userText: '', sent: 'yes', ...fields }
}

/** Fold `events`, then keep folding `more` from that state. */
function then(state, events) {
  return foldBookingEvents(events, { state })
}

test('definition declares the key, state version and a summary-excluded wire', () => {
  assert.equal(definition.key, 'eit-booking')
  assert.equal(definition.stateVersion, 1)
  assert.equal(definition.wire.summary, false)
  assert.equal(typeof definition.init, 'function')
  assert.equal(typeof definition.apply, 'function')
  assert.equal(typeof definition.wire.view, 'function')
})

test('init is pure JSON whose wire view shares the chats reference', () => {
  const state = definition.init({}, 0)
  assert.deepEqual(state, { chats: {}, commands: {}, view: { v: 1, chats: {} } })
  assert.equal(state.view.chats, state.chats)
  assert.deepEqual(bookingViewOf(state), { v: 1, chats: {} })
  assert.doesNotThrow(() => definition.stateSchema.parse(state))
  assert.doesNotThrow(() => definition.wire.viewSchema.parse(definition.wire.view(state)))
})

test('the seed folds only eit_nexus_chat cards and keeps summary verbatim', () => {
  const state = foldBookingEvents([seedEvent(0, [card()])])
  const chat = state.chats[CHAT]
  assert.equal(chat.actions.length, 1)
  assert.equal(chat.actions[0].id, 'a1')
  assert.equal(chat.actions[0].status, 'pending')
  assert.equal(chat.actions[0].summary, '篮球馆 3 号场地\n2026-12-06 18:00-19:00')
  assert.deepEqual(chat.actions[0].schedule_check, { status: 'clear', message: '已核对课表' })
  assert.equal(chat.actions[0].expires, 1_767_000_000)
  assert.equal(chat.actions[0].turn_id, 42)
  assert.equal(chat.actions[0].result, undefined, 'an empty result is not stored as text')
  assert.deepEqual(chat.overlays, {})
  assert.deepEqual(state.commands, {})
  assert.equal(state.view.chats, state.chats)
})

test('foreign events, malformed meta and unparsable commands return the same reference', () => {
  const state = foldBookingEvents([seedEvent(0, [card()])])
  const cases = [
    bookingEvent(1, 'turn/start', { turn: 1 }),
    bookingEvent(2, 'user/message', { message: { role: 'user', content: [] } }),
    bookingEvent(3, 'assistant/message', { message: { role: 'assistant', content: [] } }),
    bookingEvent(4, 'tool/call', { turn: 0, step: 1, callId: 'c', name: 'eit_nexus_status', arguments: '{}' }),
    bookingEvent(5, 'request/header', { header: {}, reason: 'initial' }),
    // another tool produced this result
    seedEvent(6, [card({ id: 'zz' })], { toolName: 'eit_nexus_search' }),
    // a failed call carries no card truth
    seedEvent(7, [card({ id: 'zz' })], { isError: true }),
    // unknown seed version, bad chatId, missing/!array cards, non-object meta
    seedEvent(8, [card({ id: 'zz' })], { meta: { v: 2, chatId: CHAT, cards: [card({ id: 'zz' })] } }),
    seedEvent(9, [card({ id: 'zz' })], { meta: { v: 1, chatId: 'bad id!', cards: [] } }),
    seedEvent(10, [card({ id: 'zz' })], { meta: { v: 1, chatId: CHAT, cards: 'nope' } }),
    seedEvent(11, [card({ id: 'zz' })], { meta: { v: 1, chatId: CHAT } }),
    seedEvent(12, [card({ id: 'zz' })], { meta: 'nope' }),
    seedEvent(13, [card({ id: 'zz' })], { meta: null }),
    // no meta at all
    bookingEvent(14, 'tool/result', { turn: 0, step: 1, message: { role: 'tool', content: [], name: 'eit_nexus_chat' } }),
    // unknown command names and refused argument lines
    runEvent(15, 'cmd-a', ' confirm chat-1 a1', 'other-command'),
    runEvent(16, 'cmd-b', ' bogus chat-1 a1'),
    runEvent(17, 'cmd-c', ' confirm chat-1'),
    runEvent(18, 'cmd-d', ' confirm chat-1 a1 extra'),
    runEvent(19, 'cmd-e', ' refresh'),
    runEvent(20, 'cmd-f', ' pick chat-1 a1'),
    runEvent(21, 'cmd-g', undefined),
    bookingEvent(22, 'command/run', 'not-an-object'),
    bookingEvent(23, 'command/done', { commandId: 'has space' }),
    bookingEvent(24, 'command/done', {}),
  ]
  let current = state
  for (const event of cases) {
    const next = definition.apply(current, event)
    assert.equal(next, current, `event seq ${event.seq} must not touch the state`)
    current = next
  }
  assert.equal(current.view, state.view)
  assert.equal(current.chats[CHAT].actions[0].id, 'a1')
})

test('a DSH-shaped result (no message name, nested presentationMeta) still seeds', () => {
  const event = bookingEvent(0, 'tool/result', {
    turn: 0,
    step: 1,
    message: {
      role: 'tool',
      id: 'msg-0',
      source: { kind: 'tool', callId: 'call-0' },
      toolCallId: 'call-0',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    },
    meta: { presentationMeta: { v: 1, chatId: CHAT, cards: [card()] } },
  }, { surfaceOp: 'append' })
  const state = foldBookingEvents([event])
  assert.equal(state.chats[CHAT].actions[0].id, 'a1')
  assert.equal(state.chats[CHAT].actions[0].status, 'pending')
})

test('an empty seed for a known chat is still a no-op', () => {
  const seeded = foldBookingEvents([seedEvent(0, [card()])])
  assert.equal(then(seeded, [seedEvent(1, [])]), seeded)
  assert.equal(foldBookingEvents([seedEvent(0, [])]).chats[CHAT], undefined)
})

test('run marks submitting and done releases it while applying the reported card', () => {
  const submitting = foldBookingEvents([seedEvent(0, [card()]), runEvent(1, 'cmd-1', ' confirm chat-1 a1')])
  assert.deepEqual(submitting.chats[CHAT].overlays.a1.pending, [{ commandId: 'cmd-1', op: 'confirm' }])
  assert.equal(submitting.chats[CHAT].actions[0].status, 'pending', 'no optimistic terminal state')
  assert.deepEqual(Object.keys(submitting.commands), ['cmd-1'])

  const settled = then(submitting, [doneEvent(2, 'cmd-1', envelope('confirm', {
    userText: '已提交预约，请选择是否撤回。',
    action: card({ status: 'done', result: '预约号 A-771' }),
  }))])
  assert.deepEqual(settled.commands, {})
  assert.deepEqual(Object.keys(settled.view.chats), [CHAT])
  const chat = settled.chats[CHAT]
  assert.equal(chat.actions[0].status, 'done')
  assert.equal(chat.actions[0].result, '预约号 A-771')
  const overlay = chat.overlays.a1
  assert.deepEqual(overlay.pending, [])
  assert.equal(overlay.lastOp, 'confirm')
  assert.equal(overlay.message, '已提交预约，请选择是否撤回。')
  assert.equal(overlay.kept, undefined)
  assert.doesNotThrow(() => definition.stateSchema.parse(settled))
})

test('several in-flight commands on one card settle independently', () => {
  const base = foldBookingEvents([
    seedEvent(0, [card()]),
    runEvent(1, 'cmd-1', ' confirm chat-1 a1'),
    runEvent(2, 'cmd-2', ' withdraw chat-1 a1'),
    runEvent(3, 'cmd-3', ' check chat-1 a1'),
  ])
  assert.deepEqual(base.chats[CHAT].overlays.a1.pending.map((p) => p.commandId), ['cmd-1', 'cmd-2', 'cmd-3'])

  const one = then(base, [doneEvent(4, 'cmd-2', envelope('withdraw', { userText: '撤回核对中。' }))])
  assert.deepEqual(one.chats[CHAT].overlays.a1.pending.map((p) => p.commandId), ['cmd-1', 'cmd-3'])
  assert.deepEqual(Object.keys(one.commands).sort(), ['cmd-1', 'cmd-3'])
  assert.equal(one.chats[CHAT].overlays.a1.message, '撤回核对中。')

  const all = then(one, [
    doneEvent(5, 'cmd-1', envelope('confirm', { action: card({ status: 'done' }) })),
    doneEvent(6, 'cmd-3', envelope('check', { receipt: { status: 'done', message: '校方记录一致。' } })),
  ])
  assert.deepEqual(all.chats[CHAT].overlays.a1.pending, [])
  assert.deepEqual(all.commands, {})
  assert.equal(all.chats[CHAT].actions[0].status, 'done')
})

test('a repeated run of the same commandId does not stack a second mark', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card()]),
    runEvent(1, 'cmd-1', ' confirm chat-1 a1'),
    runEvent(2, 'cmd-1', ' confirm chat-1 a1'),
  ])
  assert.deepEqual(state.chats[CHAT].overlays.a1.pending, [{ commandId: 'cmd-1', op: 'confirm' }])
})

test('a corrupt or non-envelope result keeps the card and stores a bounded, redacted note', () => {
  const leaky = `${'细节'.repeat(400)} Cookie: eit_session=leakvalue1234567890 done`
  const submitting = foldBookingEvents([seedEvent(0, [card({ status: 'done' })]), runEvent(1, 'cmd-1', ' withdraw chat-1 a1')])
  const state = then(submitting, [doneEvent(2, 'cmd-1', leaky, 'error')])
  const overlay = state.chats[CHAT].overlays.a1
  assert.deepEqual(overlay.pending, [], 'the mark is released whatever the payload was')
  assert.ok(overlay.message.length <= 300, 'the note stays bounded')
  assert.match(overlay.message, /…$/)
  const dumped = JSON.stringify(state)
  assert.ok(!dumped.includes('leakvalue1234567890'), 'a credential echo never persists')
  assert.ok(!/eit_session\s*=/i.test(dumped))
  assert.equal(state.chats[CHAT].actions[0].status, 'done', 'a failure rewrites no server status')
  assert.equal(overlay.lastOp, 'withdraw')
})

test('an envelope of a version the contract does not know is treated as corrupt', () => {
  const submitting = foldBookingEvents([seedEvent(0, [card()]), runEvent(1, 'cmd-1', ' confirm chat-1 a1')])
  const state = then(submitting, [bookingEvent(2, 'command/done', {
    commandId: 'cmd-1',
    kind: 'success',
    text: JSON.stringify({ v: 7, op: 'confirm', chatId: CHAT, userText: '未来版本。', sent: 'yes', action: card({ status: 'done' }) }),
  })])
  assert.deepEqual(state.chats[CHAT].overlays.a1.pending, [])
  assert.equal(state.chats[CHAT].actions[0].status, 'pending', 'unknown fields are ignored, not guessed')
  assert.equal(state.chats[CHAT].overlays.a1.message, '未来版本。')
})

test('a done with no text at all still releases the mark', () => {
  const submitting = foldBookingEvents([seedEvent(0, [card()]), runEvent(1, 'cmd-1', ' decline chat-1 a1')])
  const state = then(submitting, [bookingEvent(2, 'command/done', { commandId: 'cmd-1', kind: 'error' })])
  assert.deepEqual(state.chats[CHAT].overlays.a1.pending, [])
  assert.deepEqual(state.commands, {})
  assert.equal(state.chats[CHAT].actions[0].status, 'pending')
})

test('keep records the local terminal choice and survives refreshes', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-1', ' keep chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('keep', { userText: '已保留（仅本机记录）。' })),
  ])
  const overlay = state.chats[CHAT].overlays.a1
  assert.equal(overlay.kept, true)
  assert.equal(overlay.lastOp, 'keep')
  assert.deepEqual(overlay.pending, [])
  assert.equal(state.chats[CHAT].actions[0].status, 'done', 'keep never cancels the booking')

  const refreshed = then(state, [
    runEvent(3, 'cmd-2', ' refresh chat-1'),
    doneEvent(4, 'cmd-2', envelope('refresh', { actions: [card({ status: 'done' })], inFlight: [] })),
  ])
  assert.equal(refreshed.chats[CHAT].overlays.a1.kept, true, 'the local trace outlives an authoritative refresh')
  assert.equal(refreshed.chats[CHAT].overlays.a1.lastOp, 'keep', 'a refresh records no new op')
})

test('keep on a card outside the loaded seed still leaves a local trace', () => {
  const state = foldBookingEvents([
    runEvent(0, 'cmd-1', ' keep chat-1 a-unseeded'),
    doneEvent(1, 'cmd-1', envelope('keep', { actionId: 'a-unseeded', userText: '已保留。' })),
  ])
  assert.equal(state.chats[CHAT].overlays['a-unseeded'].kept, true)
})

test('withdraw choices feed C3 and a later cancel card closes them', () => {
  const choosing = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-1', ' withdraw chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('withdraw', {
      userText: '该预约有多笔订单，请选择一笔。',
      choices: [
        { order_number: 'ORD-1', label: '12-06 18:00 篮球馆' },
        { order_number: 'ORD-2', label: '12-06 19:00 篮球馆' },
      ],
    })),
  ])
  const first = choosing.chats[CHAT].overlays.a1
  assert.equal(first.choices.length, 2)
  assert.equal(first.choices[0].order_number, 'ORD-1')
  assert.equal(first.withdrawal.outcome, 'pending')
  assert.deepEqual(first.pending, [])

  const picked = then(choosing, [
    runEvent(3, 'cmd-2', ' pick chat-1 a1 ORD-2'),
    doneEvent(4, 'cmd-2', envelope('pick', {
      userText: '已提交撤回。',
      action: { id: 'a2', kind: 'booking_cancel', status: 'done', summary: '取消 12-06 18:00' },
    })),
  ])
  const overlay = picked.chats[CHAT].overlays.a1
  assert.equal(overlay.choices, undefined, 'C3 closes once a cancel card exists')
  assert.deepEqual(overlay.withdrawal, {
    outcome: 'done', actionId: 'a2', kind: 'booking_cancel', status: 'done', message: '已提交撤回。',
  })
  assert.deepEqual(picked.chats[CHAT].actions.map((a) => a.id), ['a1', 'a2'])
  assert.equal(picked.chats[CHAT].actions[0].status, 'done', 'C1 is never rewritten to revoked on a local guess')
  assert.deepEqual(Object.keys(picked.chats[CHAT].overlays), ['a1'], 'the cancel card is bound inside C2, not a top-level card')
})

test('a booking_cancel receipt in a non-terminal status keeps C2 open', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-1', ' withdraw chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('withdraw', {
      userText: '已发出撤回，正在核对。',
      action: { id: 'a2', kind: 'booking_cancel', status: 'unknown' },
    })),
  ])
  assert.equal(state.chats[CHAT].overlays.a1.withdrawal.outcome, 'unknown')
  assert.equal(state.chats[CHAT].overlays.a1.withdrawal.status, 'unknown')
})

test('checking an internal cancel card settles the original C2 and releases its pending mark', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-withdraw', ' withdraw chat-1 a1'),
    doneEvent(2, 'cmd-withdraw', envelope('withdraw', {
      action: { id: 'a2', kind: 'booking_cancel', status: 'unknown' }, userText: '撤回待核实。',
    })),
    runEvent(3, 'cmd-check', ' check chat-1 a2'),
    doneEvent(4, 'cmd-check', envelope('check', {
      actionId: 'a2', action: { id: 'a2', kind: 'booking_cancel', status: 'done' },
      receipt: { status: 'done', message: '撤回已确认。' }, userText: '核对完成。',
    })),
  ])
  assert.equal(state.chats[CHAT].overlays.a1.withdrawal.status, 'done')
  assert.equal(state.chats[CHAT].overlays.a1.withdrawal.actionId, 'a2')
  assert.deepEqual(state.chats[CHAT].overlays.a2?.pending ?? [], [])
  assert.deepEqual(state.commands, {})
})

test('action null means the school record is already cancelled', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-1', ' withdraw chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('withdraw', { userText: '校方记录已取消。', action: null })),
  ])
  const overlay = state.chats[CHAT].overlays.a1
  assert.equal(overlay.withdrawal.outcome, 'alreadyCancelled')
  assert.equal(overlay.withdrawal.message, '校方记录已取消。')
  assert.equal(overlay.withdrawal.actionId, undefined, 'no cancel card was created')
  assert.equal(state.chats[CHAT].actions.length, 1)
  assert.equal(state.chats[CHAT].actions[0].status, 'done', 'C1 waits for the refresh, per the design')
})

test('a refused cancellation check reports the reason and leaves C1 done', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-1', ' withdraw chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('withdraw', {
      userText: '这张卡当前没有可取消的订单。',
      error: { code: 'conflict', message: '没有可取消订单' },
    }), 'error'),
  ])
  assert.equal(state.chats[CHAT].overlays.a1.withdrawal.outcome, 'rejected')
  assert.equal(state.chats[CHAT].overlays.a1.withdrawal.message, '没有可取消订单')
  assert.equal(state.chats[CHAT].actions[0].status, 'done')
})

test('a receipt check writes a note without touching any status', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'unknown' })]),
    runEvent(1, 'cmd-1', ' check chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('check', {
      userText: '已按校方记录核对。',
      receipt: { status: 'done', message: '校方记录显示预约成功。' },
    })),
  ])
  const overlay = state.chats[CHAT].overlays.a1
  assert.equal(overlay.message, '已按校方记录核对。')
  assert.equal(overlay.lastOp, 'check')
  assert.equal(overlay.withdrawal, undefined)
  assert.equal(state.chats[CHAT].actions[0].status, 'unknown')
})

test('linked actions in one receipt update every card they mention', () => {
  const seeded = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' }), card({ id: 'a9', status: 'pending', summary: '羽毛球馆' })]),
  ])
  const state = then(seeded, [bookingEvent(1, 'command/done', {
    commandId: 'cmd-1',
    kind: 'success',
    text: encodeBookingEnvelope(envelope('withdraw', {
      userText: '已撤回。',
      actions: [{ id: 'a1', status: 'revoked' }, { id: 'a9', status: 'cancelled' }],
    })),
  })])
  const actions = Object.fromEntries(state.chats[CHAT].actions.map((a) => [a.id, a]))
  assert.equal(actions.a1.status, 'revoked')
  assert.equal(actions.a9.status, 'cancelled')
  assert.equal(actions.a9.summary, '羽毛球馆', 'a reported field updates only itself')
})

test('refresh replaces cards authoritatively and keeps local traces', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' }), card({ id: 'a-gone', status: 'pending' })]),
    runEvent(1, 'cmd-keep', ' keep chat-1 a1'),
    doneEvent(2, 'cmd-keep', envelope('keep', { userText: '已保留（仅本机记录）。' })),
    runEvent(3, 'cmd-gone', ' confirm chat-1 a-gone'),
    runEvent(4, 'cmd-r', ' refresh chat-1'),
    doneEvent(5, 'cmd-r', envelope('refresh', {
      userText: '状态已刷新。',
      actions: [card({ status: 'revoked' }), { id: 'a-new', kind: 'booking', status: 'pending' }],
      inFlight: ['a-gone'],
    })),
  ])
  const chat = state.chats[CHAT]
  assert.deepEqual(chat.actions.map((a) => [a.id, a.status]), [['a1', 'revoked'], ['a-new', 'pending']])
  assert.equal(chat.overlays.a1.kept, true, 'the local keep survives an authoritative refresh')
  assert.equal(chat.overlays.a1.lastOp, 'keep', 'a silent refresh records no new op')
  assert.deepEqual(chat.overlays['a-gone'].pending, [{ commandId: 'cmd-gone', op: 'confirm' }],
    'a vanished card keeps both its trace and its still-locked click')

  const swept = then(state, [
    runEvent(6, 'cmd-r2', ' refresh chat-1'),
    doneEvent(7, 'cmd-r2', envelope('refresh', {
      actions: [card({ status: 'revoked' }), { id: 'a-new', kind: 'booking', status: 'pending' }],
      inFlight: [],
    })),
  ])
  assert.deepEqual(swept.chats[CHAT].overlays['a-gone'].pending, [], 'a lost lock releases the stale mark')
  assert.equal(swept.chats[CHAT].overlays.a1.kept, true)
  assert.deepEqual(swept.commands, {})
})

test('a refresh settles cards on screen but imports no unseen receipts', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-r', ' refresh chat-1'),
    doneEvent(2, 'cmd-r', envelope('refresh', {
      userText: '状态已刷新。',
      actions: [
        card({ status: 'revoked', result: '已撤回预约。' }),
        { id: 'old-revoked', kind: 'booking', status: 'revoked' },
        { id: 'old-expired', kind: 'booking', status: 'expired' },
        { id: 'old-declined', kind: 'booking', status: 'cancelled' },
        { id: 'old-cancel-done', kind: 'booking_cancel', status: 'done' },
        { id: 'fresh-pending', kind: 'booking', status: 'pending' },
      ],
      inFlight: [],
    })),
  ])
  const chat = state.chats[CHAT]
  assert.deepEqual(
    chat.actions.map((a) => [a.id, a.status]),
    [['a1', 'revoked'], ['fresh-pending', 'pending']],
    'the visible card turns revoked; old terminal receipts stay out of this session',
  )
  assert.equal(chat.actions[0].result, '已撤回预约。')
})

test('refresh clears stale pending and commands but keeps reported in-flight ones', () => {
  const base = foldBookingEvents([
    seedEvent(0, [card()]),
    runEvent(1, 'cmd-lost', ' confirm chat-1 a1'),
    runEvent(2, 'cmd-live', ' withdraw chat-1 a2'),
    runEvent(3, 'cmd-other', ' confirm chat-2 a1'),
    runEvent(4, 'cmd-refresh', ' refresh chat-1'),
  ])
  const state = then(base, [doneEvent(5, 'cmd-refresh', envelope('refresh', {
    actions: [card()],
    inFlight: ['a2'],
  }))])
  assert.deepEqual(state.chats[CHAT].overlays.a1.pending, [])
  assert.deepEqual(state.chats[CHAT].overlays.a2.pending, [{ commandId: 'cmd-live', op: 'withdraw' }])
  assert.deepEqual(Object.keys(state.commands).sort(), ['cmd-live', 'cmd-other'])
  assert.deepEqual(state.chats['chat-2'].overlays.a1.pending, [{ commandId: 'cmd-other', op: 'confirm' }],
    'another chat is never swept by this chat’s refresh')
})

test('a refresh command is only registered: nothing visible changes', () => {
  const seeded = foldBookingEvents([seedEvent(0, [card()])])
  const state = then(seeded, [runEvent(1, 'cmd-r', ' refresh chat-1')])
  assert.deepEqual(Object.keys(state.commands), ['cmd-r'])
  assert.equal(state.chats, seeded.chats, 'no card and no overlay is invented')
  assert.equal(state.view, seeded.view, 'the wire value is not republished')
  assert.notEqual(state, seeded)
})

test('an unregistered command/done still applies its authoritative cards', () => {
  const seeded = foldBookingEvents([seedEvent(0, [card({ status: 'pending' })])])
  const state = then(seeded, [doneEvent(1, 'cmd-orphan', envelope('refresh', {
    userText: '状态已刷新。',
    actions: [card({ status: 'revoked' })],
  }))])
  assert.equal(state.chats[CHAT].actions[0].status, 'revoked', 'the reported status is copied verbatim')
  assert.deepEqual(state.chats[CHAT].overlays, {}, 'with no in-flight mark there is no overlay to write')
  assert.equal(then(state, [doneEvent(2, 'cmd-nothing', undefined)]), state)
})

test('view references stay stable across invisible, no-op and idempotent events', () => {
  const steps = scanBookingEvents([
    seedEvent(0, [card()]),          // -> steps[1]
    seedEvent(1, [card()]),          // identical re-seed: nothing moved
    runEvent(2, 'cmd-r', ' refresh chat-1'), // internal registration
    bookingEvent(3, 'turn/end', { turn: 0, reason: 'success' }),
    doneEvent(4, 'cmd-r', envelope('refresh', { actions: [card()], inFlight: [] })),
  ])
  const [initial, seeded, reseeded, registered, idle, refreshed] = steps
  assert.notEqual(initial, seeded)
  assert.equal(seeded, reseeded, 'an identical seed keeps the state reference')
  assert.equal(seeded.view, reseeded.view)
  assert.notEqual(seeded, registered, 'the state did change (a command was registered)')
  assert.equal(seeded.view, registered.view, 'invisible changes publish nothing')
  assert.equal(registered, idle, 'an unrelated event keeps the reference')
  assert.equal(registered.view, refreshed.view, 'an idempotent refresh publishes nothing')
  assert.deepEqual(refreshed.chats, seeded.chats)
})

test('oversized and hostile remote payloads stay bounded and inert', () => {
  const huge = card({
    summary: 'X'.repeat(5000),
    result: 'Y'.repeat(5000),
    kind: 'K'.repeat(500),
    schedule_check: { status: 'conflict', message: 'M'.repeat(5000) },
    items: Array.from({ length: 400 }, (_, i) => ({ n: i, text: 't'.repeat(900), nested: { deep: 1 } })),
    records_url: 'javascript:alert(1)',
    repeat: true,
    expires: 1.5,
    turn_id: -3,
  })
  const state = foldBookingEvents([seedEvent(0, [huge, { id: 'bad id!' }, { status: 'pending' }, null])])
  const chat = state.chats[CHAT]
  assert.equal(chat.actions.length, 1, 'a card without a usable id is dropped')
  const action = chat.actions[0]
  assert.equal(action.summary.length, 600)
  assert.equal(action.result.length, 600)
  assert.equal(action.kind.length, 40)
  assert.equal(action.schedule_check.message.length, 300)
  assert.equal(action.items.length, 20)
  assert.deepEqual(Object.keys(action.items[0]).sort(), ['n', 'text'], 'nested values are dropped')
  assert.equal(action.records_url, undefined, 'only http(s) urls survive')
  assert.equal(action.repeat, true)
  assert.equal(action.expires, undefined, 'a non-integer expires is dropped')
  assert.equal(action.turn_id, undefined, 'a negative turn_id is dropped')
  assert.doesNotThrow(() => definition.stateSchema.parse(state))
})

test('card, overlay and in-flight counts are capped', () => {
  const many = Array.from({ length: 120 }, (_, i) => card({ id: `a${i}` }))
  assert.equal(foldBookingEvents([seedEvent(0, many)]).chats[CHAT].actions.length, 40)
  const runs = Array.from({ length: 12 }, (_, i) => runEvent(1 + i, `cmd-${i}`, ' confirm chat-1 a1'))
  assert.equal(foldBookingEvents([seedEvent(0, [card()]), ...runs]).chats[CHAT].overlays.a1.pending.length, 8)
})

test('an overlay for a card never seeded yet still tracks the click', () => {
  const state = foldBookingEvents([runEvent(0, 'cmd-1', ' confirm chat-9 a1')])
  assert.deepEqual(state.chats['chat-9'].actions, [])
  assert.deepEqual(state.chats['chat-9'].overlays.a1.pending, [{ commandId: 'cmd-1', op: 'confirm' }])
  const settled = then(state, [doneEvent(1, 'cmd-1', envelope('confirm', {
    chatId: 'chat-9',
    userText: '已提交。',
    action: card({ status: 'done' }),
  }))])
  assert.equal(settled.chats['chat-9'].actions[0].status, 'done')
  assert.deepEqual(settled.chats['chat-9'].overlays.a1.pending, [])
})

test('a settle applies to the chat its envelope names, not only the clicked one', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card()]),
    runEvent(1, 'cmd-1', ' confirm chat-1 a1'),
    seedEvent(2, [card()], { chatId: 'chat-2' }),
    doneEvent(3, 'cmd-1', envelope('confirm', { chatId: 'chat-2', userText: '已提交。', action: card({ status: 'done' }) })),
  ])
  assert.equal(state.chats['chat-2'].actions[0].status, 'done')
  assert.equal(state.chats[CHAT].actions[0].status, 'pending')
  assert.deepEqual(state.chats[CHAT].overlays.a1.pending, [], 'the originating click is still settled')
})

test('replay, split replay and checkpoint restore all agree', () => {
  const events = [
    seedEvent(0, [card(), card({ id: 'a2', status: 'pending' })]),
    runEvent(1, 'cmd-1', ' confirm chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('confirm', { userText: '已提交。', action: card({ status: 'done' }) })),
    runEvent(3, 'cmd-2', ' withdraw chat-1 a1'),
    doneEvent(4, 'cmd-2', envelope('withdraw', { choices: [{ order_number: 'ORD-1' }, { order_number: 'ORD-2' }] })),
    runEvent(5, 'cmd-3', ' pick chat-1 a1 ORD-2'),
    doneEvent(6, 'cmd-3', envelope('pick', { userText: '已撤回。', action: { id: 'a9', kind: 'booking_cancel', status: 'done' } })),
    seedEvent(7, [card({ id: 'a2', status: 'cancelled' })]),
    runEvent(8, 'cmd-4', ' refresh chat-1'),
    doneEvent(9, 'cmd-4', envelope('refresh', {
      userText: '状态已刷新。',
      actions: [
        card({ status: 'revoked' }),
        card({ id: 'a2', status: 'cancelled' }),
        { id: 'a9', kind: 'booking_cancel', status: 'done' },
      ],
      inFlight: [],
    })),
  ]
  const full = foldBookingEvents(events)
  assert.doesNotThrow(() => definition.stateSchema.parse(full))
  assert.deepEqual(full.chats[CHAT].actions.map((a) => [a.id, a.status]), [['a1', 'revoked'], ['a2', 'cancelled'], ['a9', 'done']])
  assert.deepEqual(full.commands, {})

  // folding in two passes equals folding once
  for (let cut = 1; cut < events.length; cut++) {
    const half = foldBookingEvents(events.slice(0, cut))
    assert.deepEqual(then(half, events.slice(cut)).view, full.view, `split at ${cut}`)
  }

  // checkpoint restore at every watermark equals the full fold
  for (let cut = 0; cut < events.length; cut++) {
    const row = bookingCheckpointRow(foldBookingEvents(events.slice(0, cut + 1)), cut)
    const restored = restoreBookingState(row, events.slice(cut + 1), cut + 1)
    assert.deepEqual(restored.view, full.view, `restore from seq ${cut}`)
    assert.deepEqual(definition.stateSchema.parse(restored), restored)
    assert.deepEqual(definition.wire.viewSchema.parse(definition.wire.view(restored)), restored.view)
  }

  // a version-mismatched or future-watermarked row is discarded and the whole
  // log refolds; a partial slice with no usable row refuses (as the registry does)
  assert.deepEqual(
    restoreBookingState({ ...bookingCheckpointRow(full, events.length - 1), ver: 99 }, events, 0),
    full,
  )
  assert.deepEqual(restoreBookingState(bookingCheckpointRow(full, 999), events, 0), full)
  assert.deepEqual(restoreBookingState(undefined, events, 0), full)
  assert.throws(() => restoreBookingState(undefined, events.slice(5), 5), /restore/)
  assert.throws(() => restoreBookingState(bookingCheckpointRow(full, 3), events.slice(5), 5), /restore/)
  // a usable row plus its suffix reproduces the fold exactly
  assert.deepEqual(restoreBookingState(bookingCheckpointRow(foldBookingEvents(events.slice(0, 4)), 3), events.slice(4), 4).view, full.view)
})

test('state is plain JSON: structuredClone and JSON round-trips are identical', () => {
  const state = foldBookingEvents([
    seedEvent(0, [card({ status: 'done' })]),
    runEvent(1, 'cmd-1', ' withdraw chat-1 a1'),
    doneEvent(2, 'cmd-1', envelope('withdraw', { choices: [{ order_number: 'ORD-1', flag: true, n: 2 }] })),
  ])
  assert.deepEqual(structuredClone(state), state)
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state)
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(state))), JSON.stringify(state))
})

test('schemas accept the folded shape and reject drift', () => {
  const state = foldBookingEvents([seedEvent(0, [card()])])
  assert.deepEqual(definition.stateSchema.parse(state), state)
  assert.deepEqual(definition.wire.viewSchema.parse(bookingViewOf(state)), state.view)

  assert.throws(() => definition.stateSchema.parse({ ...state, extra: 1 }), /extra/)
  assert.throws(() => definition.stateSchema.parse({ chats: {}, commands: {} }), /view/)
  assert.throws(() => definition.stateSchema.parse({
    chats: { [CHAT]: { actions: [{ id: 'a1', invented: true }], overlays: {} } },
    commands: {},
    view: state.view,
  }), /invented/)
  assert.throws(() => definition.stateSchema.parse({
    chats: { [CHAT]: { actions: [{ id: 'a1', status: 'p'.repeat(200) }], overlays: {} } },
    commands: {},
    view: state.view,
  }), /status/)
  assert.throws(() => definition.stateSchema.parse({
    chats: state.chats,
    commands: { 'cmd-1': { op: 'confirm', chatId: CHAT, cookie: 'eit_session=x' } },
    view: state.view,
  }), /cookie/)
  assert.throws(() => definition.stateSchema.parse({
    chats: { [CHAT]: { actions: [], overlays: { a1: { pending: [] }, a2: 5 } } },
    commands: {},
    view: state.view,
  }))
  assert.throws(() => definition.wire.viewSchema.parse({ v: 2, chats: {} }))
  assert.throws(() => definition.wire.viewSchema.parse({ v: 1, chats: {}, commands: {} }), /commands/)
  assert.throws(() => definition.wire.viewSchema.parse({
    v: 1,
    chats: { [CHAT]: { actions: [], overlays: {}, commands: {} } },
  }), /commands/)
})

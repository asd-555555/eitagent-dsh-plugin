/**
 * Booking card flow: the real command service, the real chat presentation meta
 * and the real projection fold, driven by a purely in-memory Nexus client.
 *
 * Each `service.run` is recorded the way the Host records it: a `command/run`
 * carrying the raw input (with the separator whitespace), then the awaited real
 * `{kind, text}` as `command/done`. The `tool/result` seed is produced by
 * `chatPresentationMeta`. The transcript is replayed by `seq` through
 * `foldBookingEvents`, so every assertion describes what the client renders.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createBookingService } from '../src/commands/booking.js'
import { BOOKING_COMMAND_NAME } from '../src/booking-contract.js'
import {
  bookingEvent,
  bookingViewOf,
  foldBookingEvents,
} from '../src/projection.js'
import { chatPresentationMeta } from '../src/tools/chat.js'
import { settingsFor } from './support.js'

const COOKIE = 'test-cookie-value-123456'
const CHAT = 'chat-1'
const C1 = 'act-1'
const BOOK2 = 'act-2'
const CANCEL = 'cancel-1'
const ORD_1 = 'ORD-20261206-01'
const ORD_2 = 'ORD-20261207-02'

const future = () => Math.floor(Date.now() / 1000) + 900

/** One sports booking card, shaped like the service reports it. */
function bookingCard(overrides = {}) {
  return {
    id: C1,
    kind: 'booking',
    status: 'pending',
    summary: '篮球馆 3 号场地\n2026-12-06 18:00-19:00',
    expires: future(),
    turn_id: 7,
    ...overrides,
  }
}

function cancelCard(overrides = {}) {
  return {
    id: CANCEL,
    kind: 'booking_cancel',
    status: 'pending',
    summary: '取消 12-06 篮球馆',
    expires: future(),
    ...overrides,
  }
}

const chatOf = (state) => state.chats[CHAT]
const overlayOf = (state, actionId) => state.chats[CHAT]?.overlays?.[actionId]

/**
 * A fake Nexus client implementing only the documented action contract. Every
 * handler receives the live `state.actions` so a test can model a server that
 * moved a card while the command was running. No network, no real client.
 */
function stubClient(initialActions, handlers = {}) {
  const state = { actions: structuredClone(initialActions) }
  const calls = []
  const record = (name, args) => calls.push({ name, args })
  return {
    state,
    calls,
    async getChat(chatId, opt) {
      record('getChat', [chatId, opt])
      if (handlers.getChat) return handlers.getChat({ chatId, state, calls })
      return { chatId, actions: structuredClone(state.actions) }
    },
    async confirmAction(actionId, opt) {
      record('confirmAction', [actionId, opt])
      if (!handlers.confirmAction) throw new Error(`unexpected confirmAction(${actionId})`)
      return handlers.confirmAction({ actionId, state, calls })
    },
    async cancelAction(actionId, opt) {
      record('cancelAction', [actionId, opt])
      if (!handlers.cancelAction) throw new Error(`unexpected cancelAction(${actionId})`)
      return handlers.cancelAction({ actionId, state, calls })
    },
    async previewCancellation(actionId, orderNumber, opt) {
      record('previewCancellation', [actionId, orderNumber, opt])
      if (!handlers.previewCancellation) throw new Error(`unexpected previewCancellation(${actionId})`)
      return handlers.previewCancellation({ actionId, orderNumber, state, calls })
    },
    async checkReceipt(actionId, opt) {
      record('checkReceipt', [actionId, opt])
      if (!handlers.checkReceipt) throw new Error(`unexpected checkReceipt(${actionId})`)
      return handlers.checkReceipt({ actionId, state, calls })
    },
  }
}

/**
 * Session transcript harness: seeds the card state from `chatPresentationMeta`
 * and appends `command/run` + `command/done` around every real `service.run`.
 */
function createHarness(initialActions, handlers = {}, options = {}) {
  const client = stubClient(initialActions, handlers)
  const service = createBookingService({
    settings: settingsFor({ enableChat: true }),
    client,
    credentials: options.credentials ?? { resolve: async () => COOKIE },
    env: options.env ?? {},
  })
  const events = []
  const runs = []
  let seq = 0
  let commandCount = 0

  const meta = chatPresentationMeta(
    { chatId: CHAT },
    { chatId: CHAT, actions: structuredClone(initialActions) },
  )
  events.push(bookingEvent(seq++, 'tool/result', {
    turn: 0,
    step: 1,
    message: { role: 'tool', id: 'msg-seed', content: [], name: 'eit_nexus_chat' },
    meta,
  }))

  function fold() {
    events.forEach((event, index) => {
      assert.equal(event.seq, index, `events must replay in seq order (slot ${index})`)
    })
    return foldBookingEvents(events)
  }

  function begin(line) {
    const commandId = `cmd-${++commandCount}`
    events.push(bookingEvent(seq++, 'command/run', {
      commandId,
      name: BOOKING_COMMAND_NAME,
      args: ` ${line}`,
      source: { kind: 'user' },
    }))
    return { line, commandId, afterRun: fold(), promise: service.run(line, {}) }
  }

  /** Await the real result, then record its `command/done` unless dropped. */
  async function finish(handle, { dropDone = false } = {}) {
    const result = await handle.promise
    assert.equal(typeof result.text, 'string')
    assert.ok(result.kind === 'success' || result.kind === 'error', `bad kind ${result.kind}`)
    assert.ok(!result.text.includes(COOKIE), `receipt for "${handle.line}" leaked the test cookie`)
    const envelope = JSON.parse(result.text)
    assert.equal(envelope.v, 1)
    if (!dropDone) {
      events.push(bookingEvent(seq++, 'command/done', {
        commandId: handle.commandId,
        kind: result.kind,
        text: result.text,
      }))
    }
    const state = fold()
    assert.ok(!JSON.stringify(state).includes(COOKIE), 'folded projection state leaked the test cookie')
    const run = { ...handle, result, envelope, state }
    runs.push(run)
    return run
  }

  const execute = (line, runOptions) => finish(begin(line), runOptions)

  function replay() {
    const state = fold()
    bookingViewOf(state)
    return state
  }

  return { client, service, events, runs, execute, begin, finish, replay, state: fold }
}

test('confirm: a real click settles the pending seed into C1 done', async () => {
  const h = createHarness([bookingCard()], {
    confirmAction: async ({ actionId, state }) => {
      assert.equal(actionId, C1)
      state.actions = state.actions.map((card) => (card.id === actionId ? { ...card, status: 'done' } : card))
      return { status: 'done', message: `已提交预约（${COOKIE}）` }
    },
  })

  const seeded = h.state()
  assert.equal(chatOf(seeded).actions[0].status, 'pending')
  assert.deepEqual(chatOf(seeded).overlays, {})

  const click = await h.execute(`confirm ${CHAT} ${C1}`)
  assert.deepEqual(overlayOf(click.afterRun, C1).pending, [{ commandId: click.commandId, op: 'confirm' }])
  assert.equal(click.result.kind, 'success')
  assert.equal(click.envelope.op, 'confirm')
  assert.equal(click.envelope.sent, 'yes')
  assert.equal(click.envelope.actionId, C1)
  assert.equal(click.envelope.action.kind, 'booking')
  assert.equal(click.envelope.action.status, 'done')
  assert.equal(click.envelope.receipt.status, 'done')
  assert.match(click.envelope.receipt.message, /\[redacted\]/)
  assert.match(click.envelope.action.result, /\[redacted\]/)

  const state = h.replay()
  assert.equal(chatOf(state).actions[0].status, 'done')
  assert.deepEqual(overlayOf(state, C1).pending, [])
  assert.equal(overlayOf(state, C1).lastOp, 'confirm')
  assert.deepEqual(state.commands, {})
  assert.equal(h.client.calls.filter((call) => call.name === 'confirmAction').length, 1)
})

test('keep stays local, reads no credential and survives a real refresh', async () => {
  let resolved = 0
  const h = createHarness([bookingCard({ status: 'done' })], {}, {
    credentials: {
      resolve: async () => {
        resolved += 1
        return COOKIE
      },
    },
  })

  const kept = await h.execute(`keep ${CHAT} ${C1}`)
  assert.equal(kept.result.kind, 'success')
  assert.equal(kept.envelope.op, 'keep')
  assert.equal(kept.envelope.sent, 'no')
  assert.equal(h.client.calls.length, 0, 'keep must not touch the network')
  assert.equal(resolved, 0, 'keep must not read the credential')
  assert.equal(overlayOf(kept.state, C1).kept, true)
  assert.deepEqual(overlayOf(kept.state, C1).pending, [])

  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(refreshed.result.kind, 'success')
  assert.equal(refreshed.envelope.op, 'refresh')
  assert.equal(refreshed.envelope.sent, 'no')
  assert.deepEqual(refreshed.envelope.inFlight, [])
  assert.equal(overlayOf(refreshed.state, C1).kept, true, 'a refresh must not clear the local keep')
  assert.deepEqual(overlayOf(refreshed.state, C1).pending, [])
  assert.equal(chatOf(refreshed.state).actions[0].status, 'done')
  assert.deepEqual(refreshed.state.commands, {})
  assert.equal(resolved, 1, 'only the refresh reads the credential')
})

test('withdraw choices open C3 and pick settles the internal booking_cancel', async () => {
  const previews = []
  const confirmations = []
  let choicesReply
  const h = createHarness([bookingCard({ status: 'done' })], {
    previewCancellation: async ({ actionId, orderNumber, state }) => {
      previews.push([actionId, orderNumber])
      assert.equal(actionId, C1)
      if (!orderNumber) {
        choicesReply = {
          choices: [
            { order_number: ORD_1, venue: '篮球馆', day: '2026-12-06', slots: '18:00-19:00' },
            { order_number: ORD_2, venue: '羽毛球馆', day: '2026-12-07', slots: '09:00-10:00' },
          ],
          message: '有多笔可取消订单，请选择一笔。',
        }
        return choicesReply
      }
      assert.equal(orderNumber, ORD_2)
      return { action: cancelCard({ summary: `取消 ${ORD_2}` }), message: '请确认撤回。' }
    },
    confirmAction: async ({ actionId, state }) => {
      confirmations.push(actionId)
      assert.equal(actionId, CANCEL)
      state.actions = [
        bookingCard({ status: 'revoked' }),
        cancelCard({ status: 'done', summary: `取消 ${ORD_2}` }),
      ]
      return { status: 'done', message: '已撤回预约。' }
    },
  })

  const choosing = await h.execute(`withdraw ${CHAT} ${C1}`)
  assert.equal(Object.hasOwn(choicesReply, 'action'), false, 'the upstream choices reply has no action key')
  assert.equal(choosing.result.kind, 'success')
  assert.equal(choosing.envelope.op, 'withdraw')
  assert.equal(choosing.envelope.sent, 'yes')
  assert.equal(Object.hasOwn(choosing.envelope, 'choices'), true)
  assert.equal(choosing.envelope.action.id, C1, 'the choices branch keeps the original C1 action')
  assert.equal(choosing.envelope.action.kind, 'booking')
  assert.deepEqual(choosing.envelope.choices.map((item) => item.order_number), [ORD_1, ORD_2])
  assert.equal(previews.length, 1)
  assert.equal(previews[0][0], C1)
  assert.equal(previews[0][1], undefined, 'the first preview carries no order number')

  const c3 = overlayOf(choosing.state, C1)
  assert.deepEqual(c3.choices.map((item) => item.order_number), [ORD_1, ORD_2])
  assert.equal(c3.withdrawal.outcome, 'pending')
  assert.deepEqual(c3.pending, [])

  const picked = await h.execute(`pick ${CHAT} ${C1} ${ORD_2}`)
  assert.equal(picked.result.kind, 'success')
  assert.equal(picked.envelope.op, 'pick')
  assert.equal(picked.envelope.actionId, C1, 'the envelope still names the original C1')
  assert.equal(picked.envelope.action.id, CANCEL)
  assert.equal(picked.envelope.action.kind, 'booking_cancel')
  assert.equal(picked.envelope.action.status, 'done')
  assert.equal(previews.length, 2)
  assert.equal(previews[1][0], C1)
  assert.equal(previews[1][1], ORD_2, 'pick re-runs preview with the chosen order number')
  assert.deepEqual(confirmations, [CANCEL])

  const c2 = overlayOf(picked.state, C1)
  assert.equal(c2.choices, undefined, 'C3 closes once the cancel card settles')
  assert.deepEqual(c2.withdrawal, {
    outcome: 'done',
    actionId: CANCEL,
    kind: 'booking_cancel',
    status: 'done',
    message: '已撤回预约。',
  })
  const actions = chatOf(picked.state).actions
  assert.deepEqual(actions.map((action) => action.id), [C1, CANCEL])
  assert.equal(actions[0].status, 'revoked')
  assert.equal(actions[1].status, 'done')
  assert.deepEqual(Object.keys(chatOf(picked.state).overlays), [C1], 'the cancel card stays bound inside C2')
  h.replay()
})

test('withdraw choices and action:null stay strictly different', async () => {
  const choicesHarness = createHarness([bookingCard({ status: 'done' })], {
    previewCancellation: async ({ actionId }) => {
      assert.equal(actionId, C1)
      return {
        choices: [
          { order_number: ORD_1, venue: '篮球馆' },
          { order_number: ORD_2, venue: '羽毛球馆' },
        ],
        message: '有两笔订单可取消，请选择一笔。',
      }
    },
  })
  const choosing = await choicesHarness.execute(`withdraw ${CHAT} ${C1}`)
  assert.equal(Object.hasOwn(choosing.envelope, 'choices'), true)
  assert.equal(Object.hasOwn(choosing.envelope, 'action'), true)
  assert.notEqual(choosing.envelope.action, null)
  assert.equal(choosing.envelope.action.kind, 'booking')
  assert.equal(choosing.envelope.action.id, C1)
  assert.deepEqual(choosing.envelope.choices.map((item) => item.order_number), [ORD_1, ORD_2])
  const c3 = overlayOf(choosing.state, C1)
  assert.deepEqual(c3.choices.map((item) => item.order_number), [ORD_1, ORD_2])
  assert.equal(c3.withdrawal.outcome, 'pending')

  let nullReply
  const nullHarness = createHarness([bookingCard({ status: 'done' })], {
    previewCancellation: async ({ actionId, state }) => {
      assert.equal(actionId, C1)
      state.actions = [bookingCard({ status: 'revoked' })]
      nullReply = { action: null, message: '校方记录已取消。' }
      return nullReply
    },
  })
  const already = await nullHarness.execute(`withdraw ${CHAT} ${C1}`)
  assert.equal(Object.hasOwn(nullReply, 'action'), true)
  assert.equal(nullReply.action, null, 'the upstream already_cancelled reply carries action:null')
  assert.equal(Object.hasOwn(nullReply, 'choices'), false)
  assert.equal(Object.hasOwn(already.envelope, 'action'), true)
  assert.equal(already.envelope.action, null, 'only already_cancelled sends action:null')
  assert.equal(Object.hasOwn(already.envelope, 'choices'), false, 'action:null is never a choices reply')
  assert.deepEqual(already.envelope.actions.map((action) => action.id), [C1])

  const overlay = overlayOf(already.state, C1)
  assert.deepEqual(overlay.withdrawal, {
    outcome: 'alreadyCancelled',
    status: 'already_cancelled',
    message: '校方记录已取消。',
  })
  assert.equal(Object.hasOwn(overlay, 'choices'), false, 'already_cancelled never opens C3')
  assert.equal(chatOf(already.state).actions[0].status, 'revoked')
  assert.deepEqual(Object.keys(chatOf(already.state).overlays), [C1], 'no cancel card is invented')
  nullHarness.replay()
})

test('withdraw internal confirm 4xx becomes a retryable failure, not permanent running', async () => {
  const h = createHarness([bookingCard({ status: 'done' })], {
    previewCancellation: async () => ({ action: cancelCard(), message: '已生成取消卡。' }),
    confirmAction: async () => {
      const error = new Error('订单状态已变化')
      error.code = 'http_status'
      error.status = 409
      throw error
    },
  })
  const rejected = await h.execute(`withdraw ${CHAT} ${C1}`)
  assert.equal(rejected.result.kind, 'error')
  assert.equal(rejected.envelope.sent, 'yes')
  assert.equal(rejected.envelope.action.status, 'pending')
  assert.equal(overlayOf(rejected.state, C1).withdrawal.outcome, 'rejected')
  assert.equal(overlayOf(rejected.state, C1).withdrawal.status, 'failed')

  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(overlayOf(refreshed.state, C1).withdrawal.status, 'failed')
})

test('withdraw unknown is settled by checking the internal cancel card', async () => {
  const h = createHarness([bookingCard({ status: 'done' })], {
    previewCancellation: async ({ actionId }) => {
      assert.equal(actionId, C1)
      return { action: cancelCard(), message: '已生成取消卡。' }
    },
    confirmAction: async ({ actionId, state }) => {
      assert.equal(actionId, CANCEL)
      state.actions = [bookingCard({ status: 'done' }), cancelCard({ status: 'unknown' })]
      return { status: 'unknown', message: '回执超时，尚未确认。' }
    },
    checkReceipt: async ({ actionId, state }) => {
      assert.equal(actionId, CANCEL)
      state.actions = [bookingCard({ status: 'done' }), cancelCard({ status: 'done' })]
      return { status: 'done', message: '校方记录已确认撤回。' }
    },
  })

  const withdrawn = await h.execute(`withdraw ${CHAT} ${C1}`)
  assert.equal(withdrawn.result.kind, 'success')
  assert.equal(withdrawn.envelope.op, 'withdraw')
  assert.equal(withdrawn.envelope.sent, 'yes')
  assert.equal(withdrawn.envelope.action.id, CANCEL)
  assert.equal(withdrawn.envelope.action.kind, 'booking_cancel')
  assert.equal(withdrawn.envelope.action.status, 'unknown')
  const unknown = overlayOf(withdrawn.state, C1).withdrawal
  assert.equal(unknown.outcome, 'unknown')
  assert.equal(unknown.actionId, CANCEL)
  assert.equal(unknown.status, 'unknown')
  assert.equal(overlayOf(withdrawn.state, C1).choices, undefined)

  const checked = await h.execute(`check ${CHAT} ${CANCEL}`)
  assert.equal(checked.result.kind, 'success')
  assert.equal(checked.envelope.op, 'check')
  assert.equal(checked.envelope.sent, 'yes')
  assert.equal(checked.envelope.actionId, CANCEL)
  assert.equal(checked.envelope.action.kind, 'booking_cancel')
  assert.equal(checked.envelope.action.status, 'done')
  assert.deepEqual(overlayOf(checked.state, C1).withdrawal, {
    outcome: 'done',
    actionId: CANCEL,
    kind: 'booking_cancel',
    status: 'done',
    message: '核对完成：校方记录已确认。',
  })
  assert.equal(
    chatOf(checked.state).actions.find((action) => action.id === CANCEL).status,
    'done',
  )
  assert.equal(
    chatOf(checked.state).actions.find((action) => action.id === C1).status,
    'done',
    'checking the cancel card does not rewrite C1 on a local guess',
  )
  assert.deepEqual(overlayOf(checked.state, CANCEL)?.pending ?? [], [])
  assert.deepEqual(checked.state.commands, {})
  h.replay()
})

test('a lost confirm whose server card stays pending cannot be submitted again after refresh', async () => {
  const h = createHarness([bookingCard()], {
    confirmAction: async () => ({ status: 'unknown', message: '回执丢失。' }),
  })
  await h.execute(`confirm ${CHAT} ${C1}`, { dropDone: true })
  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(chatOf(refreshed.state).actions[0].status, 'pending')
  assert.deepEqual(overlayOf(refreshed.state, C1).pending, [])
  assert.equal(overlayOf(refreshed.state, C1).uncertain.op, 'confirm')

  h.client.state.actions[0].status = 'done'
  const settled = await h.execute(`refresh ${CHAT}`)
  assert.equal(chatOf(settled.state).actions[0].status, 'done')
  assert.equal(overlayOf(settled.state, C1).uncertain, undefined)
})

test('a lost withdraw reconciles an orphan cancel by turn_id before allowing check', async () => {
  const h = createHarness([bookingCard({ status: 'done', turn_id: 77 })], {
    previewCancellation: async ({ state }) => {
      const cancel = cancelCard({ status: 'pending', turn_id: 77 })
      state.actions = [bookingCard({ status: 'done', turn_id: 77 }), cancel]
      return { action: cancel }
    },
    confirmAction: async () => ({ status: 'running', message: '回执尚未返回。' }),
  })
  await h.execute(`withdraw ${CHAT} ${C1}`, { dropDone: true })
  const refreshed = await h.execute(`refresh ${CHAT}`)
  const recovered = overlayOf(refreshed.state, C1)
  assert.equal(recovered.withdrawal.actionId, CANCEL)
  assert.equal(recovered.withdrawal.status, 'running')
  assert.equal(recovered.uncertain.op, 'withdraw')

  h.client.state.actions.find((action) => action.id === CANCEL).status = 'unknown'
  const checkable = await h.execute(`refresh ${CHAT}`)
  assert.equal(overlayOf(checkable.state, C1).withdrawal.status, 'unknown')
  assert.equal(overlayOf(checkable.state, C1).uncertain, undefined)
})

test('a lost pick without a server cancel keeps choices but offers a local keep exit', async () => {
  const h = createHarness([bookingCard({ status: 'done', turn_id: 77 })], {
    previewCancellation: async ({ orderNumber }) => {
      if (!orderNumber) return { choices: [{ order_number: ORD_1 }, { order_number: ORD_2 }] }
      return { action: cancelCard({ status: 'pending', turn_id: 77 }) }
    },
    confirmAction: async () => ({ status: 'running', message: '回执尚未返回。' }),
  })
  await h.execute(`withdraw ${CHAT} ${C1}`)
  await h.execute(`pick ${CHAT} ${C1} ${ORD_2}`, { dropDone: true })
  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(overlayOf(refreshed.state, C1).uncertain.op, 'pick')
  assert.equal(overlayOf(refreshed.state, C1).choices.length, 2)

  const callsBeforeKeep = h.client.calls.length
  const kept = await h.execute(`keep ${CHAT} ${C1}`)
  assert.equal(h.client.calls.length, callsBeforeKeep, 'keep remains local')
  assert.equal(overlayOf(kept.state, C1).kept, true)
  assert.equal(overlayOf(kept.state, C1).uncertain, undefined)
})

test('a recovered failed cancel restores retryable failure semantics', async () => {
  const h = createHarness([bookingCard({ status: 'done', turn_id: 77 })], {
    previewCancellation: async () => ({ action: cancelCard({ status: 'pending', turn_id: 77 }) }),
    confirmAction: async ({ state }) => {
      state.actions = [bookingCard({ status: 'done', turn_id: 77 }), cancelCard({ status: 'failed', turn_id: 77 })]
      return { status: 'failed', message: '校方拒绝取消。' }
    },
  })
  await h.execute(`withdraw ${CHAT} ${C1}`, { dropDone: true })
  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(overlayOf(refreshed.state, C1).withdrawal.status, 'failed')
  assert.equal(overlayOf(refreshed.state, C1).uncertain, undefined)
})

test('same-turn multi-booking cancellations are never auto-linked by guess', async () => {
  const second = bookingCard({ id: BOOK2, status: 'done', turn_id: 77 })
  const h = createHarness([bookingCard({ status: 'done', turn_id: 77 }), second], {
    previewCancellation: async ({ state }) => {
      state.actions = [
        bookingCard({ status: 'done', turn_id: 77 }), second,
        cancelCard({ id: 'cancel-other', status: 'done', turn_id: 77 }),
        cancelCard({ id: CANCEL, status: 'done', turn_id: 77 }),
      ]
      return { action: cancelCard({ id: CANCEL, status: 'pending', turn_id: 77 }) }
    },
    confirmAction: async () => ({ status: 'done', message: '已取消。' }),
  })
  await h.execute(`withdraw ${CHAT} ${C1}`, { dropDone: true })
  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(overlayOf(refreshed.state, C1).withdrawal, undefined)
  assert.equal(overlayOf(refreshed.state, C1).uncertain.op, 'withdraw')
  const kept = await h.execute(`keep ${CHAT} ${C1}`)
  assert.equal(overlayOf(kept.state, C1).kept, true)
})

test('refresh uses inFlight actionIds: stale pending is swept, live pending is kept', async () => {
  let releaseSecond
  let startedSecond
  const secondStarted = new Promise((resolve) => { startedSecond = resolve })
  const secondReceipt = new Promise((resolve) => { releaseSecond = resolve })
  const h = createHarness([bookingCard(), bookingCard({ id: BOOK2, summary: '羽毛球馆 1 号场地' })], {
    confirmAction: async ({ actionId, state }) => {
      if (actionId === C1) {
        state.actions = state.actions.map((card) => (card.id === C1 ? { ...card, status: 'done' } : card))
        return { status: 'done', message: '第一张已提交。' }
      }
      assert.equal(actionId, BOOK2)
      startedSecond()
      const receipt = await secondReceipt
      state.actions = state.actions.map((card) => (card.id === BOOK2 ? { ...card, status: 'done' } : card))
      return receipt
    },
  })

  // A click whose command/done never reached the session log.
  const lost = await h.execute(`confirm ${CHAT} ${C1}`, { dropDone: true })
  assert.deepEqual(overlayOf(lost.state, C1).pending, [{ commandId: lost.commandId, op: 'confirm' }])
  assert.equal(Object.hasOwn(h.state().commands, lost.commandId), true)

  // A second click is genuinely in flight while the refresh runs.
  const live = h.begin(`confirm ${CHAT} ${BOOK2}`)
  await secondStarted
  const refreshed = await h.execute(`refresh ${CHAT}`)
  assert.equal(refreshed.envelope.op, 'refresh')
  assert.deepEqual(refreshed.envelope.inFlight, [BOOK2])
  assert.deepEqual(overlayOf(refreshed.state, C1).pending, [], 'the lost click is swept')
  assert.deepEqual(
    overlayOf(refreshed.state, BOOK2).pending,
    [{ commandId: live.commandId, op: 'confirm' }],
    'a reported in-flight actionId keeps its mark',
  )
  assert.equal(Object.hasOwn(refreshed.state.commands, lost.commandId), false)
  assert.equal(Object.hasOwn(refreshed.state.commands, live.commandId), true)

  releaseSecond({ status: 'done', message: '第二张已提交。' })
  const settled = await h.finish(live)
  assert.equal(chatOf(settled.state).actions.find((action) => action.id === BOOK2).status, 'done')
  assert.deepEqual(overlayOf(settled.state, BOOK2).pending, [])
  assert.deepEqual(settled.state.commands, {})
  h.replay()
})

test('an unknown receipt is enveloped without leaking the cookie', async () => {
  const h = createHarness([bookingCard()], {
    confirmAction: async () => {
      const error = new Error(`网关回显 ${COOKIE}`)
      error.status = 502
      throw error
    },
  })

  const click = await h.execute(`confirm ${CHAT} ${C1}`)
  assert.equal(click.result.kind, 'error')
  assert.equal(click.envelope.op, 'confirm')
  assert.equal(click.envelope.sent, 'unknown')
  assert.equal(click.envelope.error.code, 'internal_error')
  assert.match(click.envelope.error.message, /\[redacted\]/)
  assert.equal(click.envelope.receipt.status, 'unknown')
  assert.equal(click.envelope.action.status, 'unknown')
  assert.ok(!click.result.text.includes(COOKIE))
  assert.deepEqual(overlayOf(click.state, C1).pending, [])
  assert.equal(overlayOf(click.state, C1).lastOp, 'confirm')
  h.replay()
})

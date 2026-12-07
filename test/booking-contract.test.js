import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decodeBookingEnvelope,
  encodeBookingEnvelope,
  parseBookingCommand,
} from '../src/booking-contract.js'

test('booking command parser accepts the complete user-operation vocabulary', () => {
  assert.deepEqual(parseBookingCommand(' confirm  chat-1 action-1 ').value, {
    op: 'confirm', chatId: 'chat-1', actionId: 'action-1', silent: false,
  })
  assert.deepEqual(parseBookingCommand('pick chat-1 action-1 order_2').value, {
    op: 'pick', chatId: 'chat-1', actionId: 'action-1', orderNumber: 'order_2', silent: false,
  })
  assert.deepEqual(parseBookingCommand('refresh chat-1 auto').value, {
    op: 'refresh', chatId: 'chat-1', silent: true,
  })
  for (const op of ['decline', 'withdraw', 'keep', 'check']) {
    assert.equal(parseBookingCommand(`${op} chat-1 action-1`).ok, true, op)
  }
})

test('booking command parser rejects malformed input before any network call', () => {
  for (const input of [
    '', 'unknown chat-1 action-1', 'confirm chat-1', 'confirm bad/id action-1',
    'confirm chat-1 bad/id', 'pick chat-1 action-1 bad/order', 'refresh chat-1 noisy',
  ]) {
    assert.equal(parseBookingCommand(input).ok, false, input)
  }
})

test('booking envelope round-trips and rejects unsupported outer shapes', () => {
  const text = encodeBookingEnvelope({
    op: 'keep', chatId: 'chat-1', actionId: 'action-1', userText: '已保留', sent: 'no', silent: false,
  })
  assert.deepEqual(decodeBookingEnvelope(text), {
    v: 1, op: 'keep', chatId: 'chat-1', actionId: 'action-1', userText: '已保留', sent: 'no', silent: false,
  })
  assert.equal(decodeBookingEnvelope(encodeBookingEnvelope({
    op: 'invalid', chatId: '', userText: '参数错误', sent: 'no',
  }))?.op, 'invalid')
  assert.equal(decodeBookingEnvelope('not json'), null)
  assert.equal(decodeBookingEnvelope(JSON.stringify({ v: 2, op: 'keep', chatId: 'chat-1', userText: 'x', sent: 'no' })), null)
  assert.equal(decodeBookingEnvelope(JSON.stringify({ v: 1, op: 'keep', chatId: 'chat-1', userText: 'x', sent: 'maybe' })), null)
})

/** Shared, dependency-free contracts for the booking command and projection. */

export const BOOKING_COMMAND_NAME = 'eit-booking'
export const BOOKING_PROJECTION_KEY = 'eit-booking'
export const BOOKING_ENVELOPE_VERSION = 1
export const BOOKING_PRESENTATION_VERSION = 1
export const BOOKING_STATE_VERSION = 1

export const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const ACTION_ID = CHAT_ID
export const ORDER_NUMBER = /^[A-Za-z0-9_-]{1,80}$/

export const BOOKING_OPERATIONS = Object.freeze([
  'confirm', 'decline', 'withdraw', 'keep', 'pick', 'refresh', 'check',
])

function failure(message) {
  return { ok: false, error: { code: 'invalid_arguments', message } }
}

/**
 * Parse the rawInput portion of `/eit-booking`. The command runtime includes
 * the separator whitespace in rawInput, so trimming here is intentional.
 *
 * @param {unknown} rawInput
 */
export function parseBookingCommand(rawInput) {
  if (typeof rawInput !== 'string') return failure('预约命令参数必须是文本。')
  const tokens = rawInput.trim() ? rawInput.trim().split(/\s+/) : []
  const op = tokens[0] || ''
  if (!BOOKING_OPERATIONS.includes(op)) return failure('未知的预约操作。')
  if (op === 'refresh') {
    if (tokens.length !== 2 && !(tokens.length === 3 && tokens[2] === 'auto')) {
      return failure('refresh 需要 chatId，可选 auto。')
    }
    if (!CHAT_ID.test(tokens[1])) return failure('chatId 格式不正确。')
    return { ok: true, value: { op, chatId: tokens[1], silent: tokens[2] === 'auto' } }
  }
  const expected = op === 'pick' ? 4 : 3
  if (tokens.length !== expected) return failure(`${op} 的参数数量不正确。`)
  if (!CHAT_ID.test(tokens[1])) return failure('chatId 格式不正确。')
  if (!ACTION_ID.test(tokens[2])) return failure('actionId 格式不正确。')
  const value = { op, chatId: tokens[1], actionId: tokens[2], silent: false }
  if (op === 'pick') {
    if (!ORDER_NUMBER.test(tokens[3])) return failure('orderNumber 格式不正确。')
    value.orderNumber = tokens[3]
  }
  return { ok: true, value }
}

/** Encode the only text shape returned by the booking command. */
export function encodeBookingEnvelope(value) {
  return JSON.stringify({ v: BOOKING_ENVELOPE_VERSION, ...value })
}

/**
 * Decode the durable command envelope. Full field validation belongs to the
 * projection; this function only recognizes the versioned outer contract.
 *
 * @param {unknown} text
 */
export function decodeBookingEnvelope(text) {
  if (typeof text !== 'string' || text.length > 512 * 1024) return null
  try {
    const value = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    if (value.v !== BOOKING_ENVELOPE_VERSION) return null
    if (!BOOKING_OPERATIONS.includes(value.op) && value.op !== 'invalid') return null
    const validChat = value.op === 'invalid' ? value.chatId === '' : CHAT_ID.test(value.chatId)
    if (!validChat || typeof value.userText !== 'string') return null
    if (!['no', 'yes', 'unknown'].includes(value.sent)) return null
    return value
  } catch {
    return null
  }
}

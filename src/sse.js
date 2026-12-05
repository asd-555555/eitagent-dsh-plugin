import { EitError } from './errors.js'

/**
 * Incremental SSE reader for the Nexus chat stream.
 *
 * The server sends `data: {"type":...,"value":...}\n\n` frames with a `ping`
 * comment every ten seconds; frames may be split arbitrarily across chunks, so
 * the reader keeps a buffer and only emits complete frames. Line endings are
 * normalized per chunk (`\r\n` and lone `\r` both become `\n`), which also
 * handles a CRLF pair that straddles two chunks.
 *
 * @param {ReadableStream<Uint8Array>} body
 * @param {{maxEvents?: number, maxEventBytes?: number}} [options]
 * @returns {AsyncGenerator<{data: string}>}
 */
export async function* readSseEvents(body, options = {}) {
  const maxEvents = options.maxEvents ?? 2000
  const maxEventBytes = options.maxEventBytes ?? 256 * 1024
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let count = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      buffer = normalize(buffer)
      let cut
      while ((cut = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const event = parseEvent(raw, maxEventBytes)
        if (!event) continue
        count += 1
        if (count > maxEvents) throw new EitError('stream_too_large', `EIT Nexus 事件流超过 ${maxEvents} 条上限。`)
        yield event
      }
      if (buffer.length > maxEventBytes) {
        throw new EitError('stream_too_large', `EIT Nexus 单条事件超过 ${maxEventBytes} 字节上限。`)
      }
    }
    buffer = normalize(buffer + decoder.decode())
    const tail = parseEvent(normalizeFinal(buffer), maxEventBytes)
    if (tail) yield tail
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* already closed */
    }
  }
}

/**
 * Normalize line endings for the completed part of the buffer, but keep a
 * trailing bare `\r` for the next chunk: it may be the first half of a CRLF
 * pair, and converting it now would turn one terminator into two blank lines.
 */
function normalize(text) {
  if (!text.endsWith('\r')) return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const head = text.slice(0, -1).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  return head + '\r'
}

/** End of stream: a trailing bare `\r` is a terminator after all. */
function normalizeFinal(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function parseEvent(raw, maxEventBytes) {
  if (!raw) return null
  if (raw.length > maxEventBytes) {
    throw new EitError('stream_too_large', `EIT Nexus 单条事件超过 ${maxEventBytes} 字节上限。`)
  }
  const data = []
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    if (field !== 'data') continue
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    data.push(value)
  }
  if (data.length === 0) return null
  return { data: data.join('\n') }
}

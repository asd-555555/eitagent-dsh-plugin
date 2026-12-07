import { clipBlock, clipText, isRecord, redactSecrets, safeUrl } from './safety.js'
import { withCampusAuthorization } from './campus-auth.js'

const DAY = /^\d{4}-\d{2}-\d{2}$/
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const MAX_EVENTS = 24
const MAX_GROUPS = 16
const MAX_SLOTS = 32
const MAX_NOTICES = 8
const MAX_CARDS = 4

export function normalizeQueryDay(value) {
  const day = typeof value === 'string' ? value.trim() : ''
  if (!DAY.test(day)) return ''
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day ? '' : day
}

function nextDay(day) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

function text(value, max, secrets) {
  return clipText(redactSecrets(value, secrets), max)
}

function block(value, max, secrets) {
  const raw = String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  return clipBlock(redactSecrets(raw, secrets), max).trim()
}

function source(value, secrets) {
  return typeof value === 'string' ? safeUrl(redactSecrets(value, secrets)) : ''
}

function clock(value, secrets) {
  const raw = text(value, 80, secrets)
  const plain = /^(?:[01]?\d|2[0-3]):[0-5]\d(?:$|:)/.exec(raw)
  if (plain) return raw.slice(0, 5).padStart(5, '0')
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai',
  })
}

function mapCalendarEvents(payload, day, secrets) {
  if (!isRecord(payload) || !Array.isArray(payload.events)) return null
  const events = []
  for (const item of payload.events) {
    if (!isRecord(item) || item.source !== 'school') continue
    const title = text(item.title, 160, secrets)
    const start = clock(item.start, secrets)
    const end = clock(item.end, secrets)
    if (!title || !start) continue
    const event = { title, start, end }
    const location = text(item.location, 120, secrets)
    if (location) event.location = location
    events.push(event)
    if (events.length >= MAX_EVENTS) break
  }
  return {
    id: `schedule-${day}`,
    kind: 'schedule',
    title: '课程安排',
    day,
    source: 'https://eis.eitech.edu.cn/home/#/schedule',
    events,
  }
}

function mapScheduleEvidence(data, secrets) {
  if (!isRecord(data) || !Array.isArray(data.days)) return null
  for (const dayEntry of data.days) {
    if (!isRecord(dayEntry)) continue
    const day = normalizeQueryDay(dayEntry.date)
    if (!day || !Array.isArray(dayEntry.events)) continue
    const events = []
    for (const raw of dayEntry.events) {
      if (!isRecord(raw)) continue
      const title = text(raw.title, 160, secrets)
      const range = text(raw.time, 80, secrets)
      const match = /((?:[01]?\d|2[0-3]):[0-5]\d)\s*[–—-]\s*((?:[01]?\d|2[0-3]):[0-5]\d|24:00)/.exec(range)
      if (!title || !match) continue
      const event = { title, start: match[1].padStart(5, '0'), end: match[2].padStart(5, '0') }
      const location = text(raw.location, 120, secrets)
      if (location) event.location = location
      events.push(event)
      if (events.length >= MAX_EVENTS) break
    }
    return {
      id: `schedule-${day}`,
      kind: 'schedule',
      title: '课程安排',
      day,
      source: source(data.source, secrets) || 'https://eis.eitech.edu.cn/home/#/schedule',
      events,
    }
  }
  return null
}

function mapCampusScheduleCard(payload, day, secrets) {
  if (!isRecord(payload) || payload.kind !== 'schedule' || !['ok', 'empty'].includes(payload.status)) return null
  if (!Array.isArray(payload.columns) || !Array.isArray(payload.rows)) return null
  const columns = payload.columns.map((value) => text(value, 40, secrets))
  const titleIndex = columns.indexOf('课程')
  const timeIndex = columns.indexOf('时间')
  const locationIndex = columns.indexOf('地点')
  if (titleIndex < 0 || timeIndex < 0) return null
  const events = []
  for (const row of payload.rows) {
    if (!Array.isArray(row)) continue
    const title = text(row[titleIndex], 160, secrets)
    const range = text(row[timeIndex], 80, secrets)
    const match = /((?:[01]?\d|2[0-3]):[0-5]\d)\s*[–—-]\s*((?:[01]?\d|2[0-3]):[0-5]\d|24:00)/.exec(range)
    if (!title || !match) continue
    const event = { title, start: match[1].padStart(5, '0'), end: match[2].padStart(5, '0') }
    const location = locationIndex >= 0 ? text(row[locationIndex], 120, secrets) : ''
    if (location) event.location = location
    events.push(event)
    if (events.length >= MAX_EVENTS) break
  }
  const card = {
    id: `schedule-${day}`,
    kind: 'schedule',
    title: '课程安排',
    day,
    source: 'https://eis.eitech.edu.cn/home/#/schedule',
    checkedAt: Number.isFinite(payload.observed) ? new Date(payload.observed * 1000).toISOString() : '',
    events,
  }
  const message = text(payload.message, 300, secrets)
  if (message) card.notices = [message]
  return card
}

function mapSlots(rawSlots, secrets) {
  if (!Array.isArray(rawSlots)) return []
  const slots = []
  for (const raw of rawSlots) {
    if (!isRecord(raw)) continue
    const start = clock(raw.start, secrets)
    const end = clock(raw.end, secrets)
    if (!start || !end) continue
    const slot = { start, end, paid: raw.paid === true }
    const court = text(raw.court, 100, secrets)
    const price = text(raw.price, 40, secrets)
    if (court) slot.court = court
    if (price) slot.price = price
    slots.push(slot)
    if (slots.length >= MAX_SLOTS) break
  }
  return slots
}

function mapVenueEvidence(data, ref, secrets) {
  if (!isRecord(data) || !Array.isArray(data.availability)) return null
  const day = normalizeQueryDay(data.day)
  if (!day) return null
  const groups = []
  for (const raw of data.availability) {
    if (!isRecord(raw)) continue
    const venue = text(raw.venue, 160, secrets)
    const ground = Array.isArray(raw.grounds)
      ? raw.grounds.slice(0, 4).map((value) => text(value, 100, secrets)).filter(Boolean).join('、')
      : ''
    const slots = mapSlots(raw.slots, secrets)
    if (!venue || slots.length === 0) continue
    groups.push({ venue, ground, slots })
    if (groups.length >= MAX_GROUPS) break
  }
  const notices = []
  if (Array.isArray(data.unverified)) {
    for (const raw of data.unverified) {
      if (!isRecord(raw)) continue
      const venue = text(raw.venue, 100, secrets)
      const reason = text(raw.reason, 180, secrets)
      const notice = [venue, reason].filter(Boolean).join('：')
      if (notice) notices.push(notice)
      if (notices.length >= MAX_NOTICES) break
    }
  }
  if (groups.length === 0 && notices.length === 0) notices.push('本轮证据中没有可约时段。')
  const sport = text(data.sport, 60, secrets)
  return {
    id: `venue-${ref}`,
    kind: 'venue_availability',
    title: sport ? `${sport} · 可约时段` : '场馆可约时段',
    day,
    source: source(data.source, secrets),
    checkedAt: text(data.checked_at, 80, secrets),
    groups,
    notices,
  }
}

function summaryCard(result, day, secrets) {
  if (!day || !result.answer || (result.actions || []).some((action) => action?.kind === 'booking')) return null
  const summary = block(result.answer, 3000, secrets)
  if (!summary) return null
  return {
    id: `summary-${day}`,
    kind: 'query_summary',
    title: '查询摘要（未获得结构化回执）',
    day,
    source: '',
    summary,
    events: [],
    groups: [],
    notices: ['以下内容由 Nexus 原回答转述，未作为精确课程表或场地数据核对。'],
  }
}

/**
 * Read only the current account's saved evidence and calendar. No campus tool,
 * booking preparation or write endpoint is called by this module.
 */
export async function loadQueryInfo(client, result, request, options = {}) {
  const day = normalizeQueryDay(request.day)
  const chatId = typeof result.chatId === 'string' ? result.chatId : ''
  if (!SEGMENT.test(chatId) || !day) return { ...result, infoCards: [] }
  const secrets = options.secrets || []

  const [calendarResult, taskResult] = await Promise.all([
    day && typeof client.calendarEvents === 'function'
      ? client.calendarEvents(day, nextDay(day), options).catch(() => null)
      : Promise.resolve(null),
    typeof client.currentTask === 'function'
      ? client.currentTask(chatId, options).catch(() => null)
      : Promise.resolve(null),
  ])

  const cards = []
  let calendar = mapCalendarEvents(calendarResult, day, secrets)
  // A saved calendar can be empty merely because it has not synced. In that
  // case use the existing read-only Spotlight schedule card as a direct check.
  if (day && (!calendar || calendar.events.length === 0) && typeof client.campusScheduleCard === 'function') {
    try {
      const authorized = await withCampusAuthorization(client, '/api/nexus/v1/campus-card', options)
      const payload = await client.campusScheduleCard(day, authorized)
      const direct = mapCampusScheduleCard(payload, day, secrets)
      if (direct && (direct.events.length > 0 || !calendar)) calendar = direct
    } catch {
      // Keep the saved-calendar result (or the labelled summary) on failure.
    }
  }
  if (calendar) cards.push(calendar)

  const task = isRecord(taskResult) && isRecord(taskResult.task) ? taskResult.task : null
  const steps = task && Array.isArray(task.steps) ? task.steps : []
  const taskId = task && typeof task.id === 'string' ? task.id : ''
  const refs = []
  if (SEGMENT.test(taskId) && typeof client.taskEvidence === 'function') {
    for (const step of steps) {
      if (!isRecord(step) || !['campus_venue_availability', 'campus_section'].includes(step.tool)) continue
      if (typeof step.ref !== 'string' || !SEGMENT.test(step.ref)) continue
      refs.push({ tool: step.tool, ref: step.ref })
      if (refs.length >= 6) break
    }
  }
  const evidence = await Promise.all(refs.map((entry) =>
    client.taskEvidence(chatId, taskId, entry.ref, options)
      .then((value) => ({ ...entry, value }))
      .catch(() => null),
  ))
  for (const entry of evidence) {
    if (!entry || !isRecord(entry.value)) continue
    const data = entry.value.data
    if (entry.tool === 'campus_venue_availability') {
      const card = mapVenueEvidence(data, entry.ref, secrets)
      if (card) cards.push(card)
    } else if (!calendar) {
      const card = mapScheduleEvidence(data, secrets)
      if (card) cards.push(card)
    }
    if (cards.length >= MAX_CARDS) break
  }
  if (cards.length === 0) {
    const summary = summaryCard(result, day, secrets)
    if (summary) cards.push(summary)
  }
  return { ...result, infoCards: cards.slice(0, MAX_CARDS) }
}

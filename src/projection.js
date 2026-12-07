/**
 * The `eit-booking` session projection: folds committed session events into the
 * bounded, pure-JSON card state the booking cards render from.
 *
 * Folded events only (docs/预约卡片设计.md §6 — no custom event types):
 *  - `tool/result` of `eit_nexus_chat` or `eit_campus_booking_prepare` → the
 *    card seed (`presentationMeta`; the latter uses the internal `campus` id)
 *  - `command/run`  of `eit-booking`   → the local in-flight mark (`submitting`)
 *  - `command/done` of `eit-booking`   → authoritative envelope application
 *
 * Rules this module carries:
 *  - remote text is untrusted: control characters stripped, credential-shaped
 *    substrings redacted, every string and array bounded. `summary` keeps its
 *    line structure and is never parsed for fields;
 *  - server statuses are copied, never inferred: a click never writes
 *    `revoked`/`done`/`cancelled` the Host did not report;
 *  - an event this unit does not own, or a malformed payload, returns the
 *    *same state reference*, so the live drive publishes nothing;
 *  - `state.chats` is the whole visible payload, so `state.view.chats` holds the
 *    same reference and the wire value only changes when a card really moved.
 *
 * @module src/projection
 */

import { z } from 'zod'
import {
  ACTION_ID,
  BOOKING_COMMAND_NAME,
  BOOKING_OPERATIONS,
  BOOKING_PRESENTATION_VERSION,
  BOOKING_PROJECTION_KEY,
  BOOKING_STATE_VERSION,
  CHAT_ID,
  decodeBookingEnvelope,
  parseBookingCommand,
} from './booking-contract.js'
import { isRecord, redactSecrets, safeUrl } from './safety.js'
import { CHAT_TOOL_NAME } from './tools/chat.js'
import { CAMPUS_BOOKING_TOOL_NAME } from './tools/campus-booking.js'

/** Whole-document caps: the projection stays a bounded value, never a sink. */
const MAX_CHATS = 32
const MAX_ACTIONS = 40
const MAX_OVERLAYS = 64
const MAX_PENDING = 8
const MAX_CHOICES = 20
const MAX_KEYS = 16

const MAX_INFO_CARDS = 4
const MAX_INFO_EVENTS = 24
const MAX_INFO_GROUPS = 16
const MAX_INFO_SLOTS = 32
const MAX_INFO_NOTICES = 8

const WIDTH_ID = 128
const WIDTH_KIND = 40
const WIDTH_TEXT = 600
const WIDTH_NOTE = 300
const WIDTH_INFO_TITLE = 160
const WIDTH_INFO_SMALL = 120
const WIDTH_INFO_COURT = 100
const WIDTH_INFO_TINY = 40
const WIDTH_INFO_CHECKED = 80
const WIDTH_INFO_SUMMARY = 3000

const OPERATION_SET = new Set(BOOKING_OPERATIONS)

/** Read-only query cards: presentation only, never a clickable booking card. */
const INFO_CARD_KINDS = Object.freeze(['schedule', 'venue_availability', 'query_summary'])
const INFO_KIND_SET = new Set(INFO_CARD_KINDS)

/* ------------------------------------------------------------------ */
/* schemas (zod 4)                                                     */
/* ------------------------------------------------------------------ */

/** Bounded remote record of scalars: choices and `items` have no fixed shape. */
const scalarRecordSchema = z.record(
  z.string().min(1).max(64),
  z.union([z.string().max(WIDTH_TEXT), z.number().finite(), z.boolean()]),
)

/** One server card, reported fields only (§3.1: passthrough, never invented). */
const actionSchema = z.object({
  id: z.string().min(1).max(WIDTH_ID),
  kind: z.string().min(1).max(WIDTH_KIND).optional(),
  status: z.string().min(1).max(WIDTH_KIND).optional(),
  summary: z.string().min(1).max(WIDTH_TEXT).optional(),
  result: z.string().min(1).max(WIDTH_TEXT).optional(),
  expires: z.number().int().finite().optional(),
  turn_id: z.number().int().nonnegative().optional(),
  schedule_check: z.object({
    status: z.string().min(1).max(WIDTH_KIND).optional(),
    message: z.string().min(1).max(WIDTH_NOTE).optional(),
    source: z.string().min(1).max(WIDTH_NOTE).optional(),
  }).strict().optional(),
  records_url: z.string().min(1).max(1200).optional(),
  repeat: z.boolean().optional(),
  items: z.array(scalarRecordSchema).max(MAX_CHOICES).optional(),
}).strict()

/** One click still waiting for its `command/done`. */
const pendingSchema = z.object({
  commandId: z.string().min(1).max(WIDTH_ID),
  op: z.enum(BOOKING_OPERATIONS),
}).strict()

/** C2 outcome: only `booking_cancel` receipts and `action: null` write it. */
const withdrawalSchema = z.object({
  outcome: z.enum([
    'pending', 'done', 'unknown', 'failed', 'expired', 'cancelled', 'alreadyCancelled', 'rejected',
  ]),
  actionId: z.string().min(1).max(WIDTH_ID).optional(),
  kind: z.string().min(1).max(WIDTH_KIND).optional(),
  status: z.string().min(1).max(WIDTH_KIND).optional(),
  message: z.string().min(1).max(WIDTH_NOTE).optional(),
}).strict()

/** Local overlay of one card: in-flight clicks, `kept`, C3 choices, C2 note. */
const overlaySchema = z.object({
  pending: z.array(pendingSchema).max(MAX_PENDING),
  kept: z.boolean().optional(),
  choices: z.array(scalarRecordSchema).max(MAX_CHOICES).optional(),
  withdrawal: withdrawalSchema.optional(),
  uncertain: z.object({
    op: z.enum(BOOKING_OPERATIONS),
    message: z.string().min(1).max(WIDTH_NOTE),
  }).strict().optional(),
  message: z.string().min(1).max(WIDTH_NOTE).optional(),
  lastOp: z.enum(BOOKING_OPERATIONS).optional(),
}).strict()

/** One `schedule` row. `end` may be empty when the source has no end time. */
const infoEventSchema = z.object({
  title: z.string().min(1).max(WIDTH_INFO_TITLE),
  start: z.string().min(1).max(WIDTH_INFO_TINY),
  end: z.string().max(WIDTH_INFO_TINY),
  location: z.string().min(1).max(WIDTH_INFO_SMALL).optional(),
}).strict()

/** One venue slot. `paid` is always reported, never inferred. */
const infoSlotSchema = z.object({
  court: z.string().min(1).max(WIDTH_INFO_COURT).optional(),
  start: z.string().min(1).max(WIDTH_INFO_TINY),
  end: z.string().min(1).max(WIDTH_INFO_TINY),
  paid: z.boolean(),
  price: z.string().min(1).max(WIDTH_INFO_TINY).optional(),
}).strict()

const infoGroupSchema = z.object({
  venue: z.string().min(1).max(WIDTH_INFO_TITLE),
  ground: z.string().max(WIDTH_INFO_SMALL),
  slots: z.array(infoSlotSchema).max(MAX_INFO_SLOTS),
}).strict()

/**
 * One read-only information card: at most four per chat, every string and
 * array bounded, unknown keys rejected. Field order matters only because the
 * fold compares values with `JSON.stringify`; normalization inserts in this
 * same order so a checkpoint restore and a fresh fold agree.
 */
const infoCardSchema = z.object({
  id: z.string().min(1).max(WIDTH_ID),
  kind: z.enum(INFO_CARD_KINDS),
  title: z.string().min(1).max(WIDTH_INFO_TITLE),
  day: z.string().min(1).max(WIDTH_INFO_TINY),
  source: z.string().min(1).max(1200).optional(),
  checkedAt: z.string().min(1).max(WIDTH_INFO_CHECKED).optional(),
  summary: z.string().min(1).max(WIDTH_INFO_SUMMARY).optional(),
  events: z.array(infoEventSchema).max(MAX_INFO_EVENTS).optional(),
  groups: z.array(infoGroupSchema).max(MAX_INFO_GROUPS).optional(),
  notices: z.array(z.string().min(1).max(WIDTH_NOTE)).max(MAX_INFO_NOTICES).optional(),
}).strict()

const chatSchema = z.object({
  actions: z.array(actionSchema).max(MAX_ACTIONS),
  overlays: z.record(z.string().min(1).max(WIDTH_ID), overlaySchema),
  infoCards: z.array(infoCardSchema).max(MAX_INFO_CARDS).default([]),
}).strict()

/** Internal: which chat/card a `commandId` belongs to. Never on the wire. */
const commandSchema = z.object({
  op: z.enum(BOOKING_OPERATIONS),
  chatId: z.string().min(1).max(WIDTH_ID),
  actionId: z.string().min(1).max(WIDTH_ID).optional(),
  orderNumber: z.string().min(1).max(80).optional(),
}).strict()

const chatMapSchema = z.record(z.string().min(1).max(WIDTH_ID), chatSchema)

/** Client wire value: `{ v: 1, chats }`. */
const viewSchema = z.object({
  v: z.literal(BOOKING_PRESENTATION_VERSION),
  chats: chatMapSchema,
}).strict()

const stateSchema = z.object({
  chats: chatMapSchema,
  commands: z.record(z.string().min(1).max(WIDTH_ID), commandSchema),
  view: viewSchema,
}).strict()

/* ------------------------------------------------------------------ */
/* bounded normalization                                               */
/* ------------------------------------------------------------------ */

/** Strip control characters, redact credential echoes, collapse, then bound. */
function safeText(value, max) {
  if (typeof value !== 'string') return ''
  const text = redactSecrets(
    value.replace(/\u0000/g, '').replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' '),
  ).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** Same bounds, but line structure survives (server summaries are multi-line). */
function safeBlock(value, max) {
  if (typeof value !== 'string') return ''
  const text = redactSecrets(
    value.replace(/\u0000/g, '').replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' '),
  ).replace(/[ \t]+/g, ' ').trim()
  if (!text) return ''
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** Only an identifier that could actually be clicked survives. */
function safeId(value, pattern = ACTION_ID) {
  const text = safeText(value, WIDTH_ID)
  return pattern.test(text) ? text : ''
}

const OPAQUE_ID = /^[^\s\u0000-\u001f]{1,128}$/

/** A Host-minted pairing id: bounded and opaque, not a card identifier. */
function safeCommandId(value) {
  const text = safeText(value, WIDTH_ID)
  return OPAQUE_ID.test(text) ? text : ''
}

/** Keep scalars only, so a remote record can never grow the document. */
function safeRecord(value) {
  if (!isRecord(value)) return null
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, MAX_KEYS)) {
    const name = safeText(key, 64)
    if (!name) continue
    if (typeof item === 'boolean') out[name] = item
    else if (typeof item === 'number' && Number.isFinite(item)) out[name] = item
    else if (typeof item === 'string') {
      const text = safeBlock(item, WIDTH_TEXT)
      if (text) out[name] = text
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function safeRecordList(value, max = MAX_CHOICES) {
  if (!Array.isArray(value)) return null
  const items = value.map(safeRecord).filter((item) => item !== null)
  return items.length > 0 ? items.slice(0, max) : null
}

/** One card from a seed or an envelope; absent fields stay absent. */
function normalizeAction(raw) {
  if (!isRecord(raw)) return null
  const id = safeId(raw.id)
  if (!id) return null
  const out = { id }
  for (const field of ['kind', 'status']) {
    const text = safeText(raw[field], WIDTH_KIND)
    if (text) out[field] = text
  }
  for (const field of ['summary', 'result']) {
    const text = safeBlock(raw[field], WIDTH_TEXT)
    if (text) out[field] = text
  }
  if (Number.isInteger(raw.expires)) out.expires = raw.expires
  if (Number.isInteger(raw.turn_id) && raw.turn_id >= 0) out.turn_id = raw.turn_id
  if (isRecord(raw.schedule_check)) {
    const check = {}
    const status = safeText(raw.schedule_check.status, WIDTH_KIND)
    const message = safeBlock(raw.schedule_check.message, WIDTH_NOTE)
    const source = safeBlock(raw.schedule_check.source, WIDTH_NOTE)
    if (status) check.status = status
    if (message) check.message = message
    if (source) check.source = source
    if (Object.keys(check).length > 0) out.schedule_check = check
  }
  const url = safeUrl(raw.records_url)
  if (url) out.records_url = url
  if (typeof raw.repeat === 'boolean') out.repeat = raw.repeat
  const items = safeRecordList(raw.items)
  if (items) out.items = items
  return out
}

function normalizeActions(list, max = MAX_ACTIONS) {
  if (!Array.isArray(list)) return []
  return list.slice(0, max).map(normalizeAction).filter((item) => item !== null)
}

/* ---------- read-only information cards (presentation only) ---------- */

function normalizeInfoEvent(raw) {
  if (!isRecord(raw)) return null
  const title = safeText(raw.title, WIDTH_INFO_TITLE)
  const start = safeText(raw.start, WIDTH_INFO_TINY)
  if (!title || !start) return null
  const event = { title, start, end: safeText(raw.end, WIDTH_INFO_TINY) }
  const location = safeText(raw.location, WIDTH_INFO_SMALL)
  if (location) event.location = location
  return event
}

function normalizeInfoEvents(list) {
  if (!Array.isArray(list)) return []
  const events = []
  for (const raw of list) {
    const event = normalizeInfoEvent(raw)
    if (event === null) continue
    events.push(event)
    if (events.length >= MAX_INFO_EVENTS) break
  }
  return events
}

function normalizeInfoSlot(raw) {
  if (!isRecord(raw)) return null
  const start = safeText(raw.start, WIDTH_INFO_TINY)
  const end = safeText(raw.end, WIDTH_INFO_TINY)
  if (!start || !end) return null
  const slot = {}
  const court = safeText(raw.court, WIDTH_INFO_COURT)
  if (court) slot.court = court
  slot.start = start
  slot.end = end
  slot.paid = raw.paid === true
  const price = safeText(raw.price, WIDTH_INFO_TINY)
  if (price) slot.price = price
  return slot
}

function normalizeInfoGroup(raw) {
  if (!isRecord(raw)) return null
  const venue = safeText(raw.venue, WIDTH_INFO_TITLE)
  if (!venue) return null
  const slots = []
  if (Array.isArray(raw.slots)) {
    for (const item of raw.slots) {
      const slot = normalizeInfoSlot(item)
      if (slot === null) continue
      slots.push(slot)
      if (slots.length >= MAX_INFO_SLOTS) break
    }
  }
  return { venue, ground: safeText(raw.ground, WIDTH_INFO_SMALL), slots }
}

function normalizeInfoGroups(list) {
  if (!Array.isArray(list)) return []
  const groups = []
  for (const raw of list) {
    const group = normalizeInfoGroup(raw)
    if (group === null) continue
    groups.push(group)
    if (groups.length >= MAX_INFO_GROUPS) break
  }
  return groups
}

function normalizeInfoNotices(list) {
  if (!Array.isArray(list)) return []
  const notices = []
  for (const raw of list) {
    const notice = safeText(raw, WIDTH_NOTE)
    if (!notice) continue
    notices.push(notice)
    if (notices.length >= MAX_INFO_NOTICES) break
  }
  return notices
}

/**
 * One read-only query card. An unusable card is dropped, never guessed at; a
 * card of a kind this projection does not know is dropped as well.
 */
function normalizeInfoCard(raw) {
  if (!isRecord(raw)) return null
  const id = safeId(raw.id)
  if (!id || !INFO_KIND_SET.has(raw.kind)) return null
  const title = safeText(raw.title, WIDTH_INFO_TITLE)
  const day = safeText(raw.day, WIDTH_INFO_TINY)
  if (!title || !day) return null
  const card = { id, kind: raw.kind, title, day }
  const source = safeUrl(safeText(raw.source, 1200))
  if (source) card.source = source
  const checkedAt = safeText(raw.checkedAt, WIDTH_INFO_CHECKED)
  if (checkedAt) card.checkedAt = checkedAt
  const summary = safeBlock(raw.summary, WIDTH_INFO_SUMMARY)
  if (card.kind === 'query_summary') {
    // A summary card with no summary has nothing to show.
    if (!summary) return null
    card.summary = summary
    card.events = []
    card.groups = []
  } else if (summary) {
    card.summary = summary
  }
  if (card.kind === 'schedule') card.events = normalizeInfoEvents(raw.events)
  else if (card.kind === 'venue_availability') card.groups = normalizeInfoGroups(raw.groups)
  const notices = normalizeInfoNotices(raw.notices)
  if (notices.length > 0) card.notices = notices
  return card
}

function normalizeInfoCards(list) {
  if (!Array.isArray(list)) return []
  const cards = []
  for (const raw of list) {
    const card = normalizeInfoCard(raw)
    if (card === null) continue
    cards.push(card)
    if (cards.length >= MAX_INFO_CARDS) break
  }
  return cards
}

/** Fill in reported fields; an unchanged merge returns the previous object. */
function mergeAction(existing, incoming) {
  if (existing === undefined) return incoming
  let changed = false
  for (const [key, value] of Object.entries(incoming)) {
    if (!sameValue(existing[key], value)) {
      changed = true
      break
    }
  }
  return changed ? { ...existing, ...incoming } : existing
}

/** Merge by id, keeping creation order (server order is the display order). */
function mergeActions(current, incoming) {
  if (incoming.length === 0) return current
  const positions = new Map(current.map((action, index) => [action.id, index]))
  const next = current.slice()
  let changed = false
  for (const action of incoming) {
    const index = positions.get(action.id)
    if (index === undefined) {
      if (next.length >= MAX_ACTIONS) continue
      positions.set(action.id, next.length)
      next.push(action)
      changed = true
      continue
    }
    const merged = mergeAction(next[index], action)
    if (merged !== next[index]) {
      next[index] = merged
      changed = true
    }
  }
  return changed ? next : current
}

function sameValue(a, b) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function sameList(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameValue(a[i], b[i])) return false
  }
  return true
}

/** Drop empty/absent keys so an unchanged settle keeps its reference. */
function prune(value, keep = []) {
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === '' || item === null) continue
    if (Array.isArray(item) && item.length === 0 && !keep.includes(key)) continue
    out[key] = item
  }
  for (const key of keep) {
    if (Object.hasOwn(out, key)) continue
    if (value[key] !== undefined) out[key] = value[key]
  }
  return out
}

/** `booking_cancel` status → C2 outcome. Unrecognized stays `unknown`. */
function withdrawalOutcome(status) {
  switch (status) {
    case 'done': return 'done'
    case 'cancelled': return 'cancelled'
    case 'expired': return 'expired'
    case 'failed': return 'failed'
    case 'unknown': return 'unknown'
    case 'pending':
    case 'running': return 'pending'
    default: return 'unknown'
  }
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* immutable plumbing that preserves references                        */
/* ------------------------------------------------------------------ */

/** New `chats` with `chatId` edited, or the same `chats` when nothing moved. */
function mapChat(chats, chatId, mutate) {
  if (!chatId) return chats
  const known = Object.hasOwn(chats, chatId)
  if (!known && Object.keys(chats).length >= MAX_CHATS) return chats
  const base = known ? chats[chatId] : { actions: [], overlays: {}, infoCards: [] }
  const next = mutate(base)
  return next === base ? chats : { ...chats, [chatId]: next }
}

/** New `overlays` with `actionId` edited, or the same object when nothing moved. */
function mapOverlay(overlays, actionId, mutate) {
  if (!actionId) return overlays
  const known = Object.hasOwn(overlays, actionId)
  if (!known && Object.keys(overlays).length >= MAX_OVERLAYS) return overlays
  const base = known ? overlays[actionId] : { pending: [] }
  const next = prune(mutate(base), ['pending'])
  if (known && sameOverlay(base, next)) return overlays
  // Drop only a genuinely empty new record. Local keep/choices/withdrawal
  // traces must survive even when their pending list is empty.
  const hasTrace = Object.keys(next).some((key) => key !== 'pending')
  if (!known && next.pending.length === 0 && !hasTrace) return overlays
  return { ...overlays, [actionId]: next }
}

function sameOverlay(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (key === 'pending') {
      const pa = a.pending ?? []
      const pb = b.pending ?? []
      if (pa.length !== pb.length) return false
      for (let i = 0; i < pa.length; i++) {
        if (pa[i].commandId !== pb[i].commandId || pa[i].op !== pb[i].op) return false
      }
      continue
    }
    if (!sameValue(a[key], b[key])) return false
  }
  return true
}

/** Commit a fold: identical visible state keeps both references stable. */
function commit(state, chats, commands) {
  const chatsSame = chats === state.chats
  const commandsSame = commands === state.commands
  if (chatsSame && commandsSame) return state
  if (chatsSame) return { ...state, commands }
  return { ...state, chats, commands, view: { v: BOOKING_PRESENTATION_VERSION, chats } }
}

/* ------------------------------------------------------------------ */
/* fold: tool/result seed                                              */
/* ------------------------------------------------------------------ */

/**
 * Read `{ v: 1, chatId, cards, infoCards? }` out of the tool's private result
 * `meta`. DSH gives a `tool/result` message no tool name, so a name that IS
 * present must be one of the two card producers (`eit_nexus_chat` or the
 * chat-free `eit_campus_booking_prepare`) and, when it is absent, the versioned
 * private shape is what identifies the producer. `chatId` may be the internal
 * `campus` namespace; it is a card-state key, never a Nexus chat.
 *
 * `infoCards` is `null` when the seed did not carry that field, so the fold can
 * tell "replace with this seed's cards" apart from "keep the old cards". A seed
 * carrying only info cards (no `cards` at all) still counts as a seed.
 */
function readSeed(event) {
  const data = event.data
  if (!isRecord(data) || !isRecord(data.message)) return null
  if (data.message.isError === true) return null
  const name = data.message.name
  if (typeof name === 'string' && name !== CHAT_TOOL_NAME && name !== CAMPUS_BOOKING_TOOL_NAME) return null
  let meta = data.meta
  if (isRecord(meta) && meta.v !== BOOKING_PRESENTATION_VERSION && isRecord(meta.presentationMeta)) {
    meta = meta.presentationMeta
  }
  if (!isRecord(meta) || meta.v !== BOOKING_PRESENTATION_VERSION) return null
  const chatId = safeId(meta.chatId, CHAT_ID)
  if (!chatId) return null
  const cards = Array.isArray(meta.cards) ? meta.cards : null
  const infoCards = Array.isArray(meta.infoCards) ? normalizeInfoCards(meta.infoCards) : null
  const hasInfoCards = infoCards !== null && infoCards.length > 0
  if (cards === null && !hasInfoCards) return null
  return { chatId, actions: normalizeActions(cards ?? []), infoCards }
}

function foldSeed(state, event) {
  const seed = readSeed(event)
  if (seed === null) return state
  const known = Object.hasOwn(state.chats, seed.chatId)
  const hasInfoCards = seed.infoCards !== null && seed.infoCards.length > 0
  // A seed with neither a booking card nor an info card creates nothing.
  if (seed.actions.length === 0 && !hasInfoCards && !known) return state
  const chats = mapChat(state.chats, seed.chatId, (chat) => {
    const actions = mergeActions(chat.actions, seed.actions)
    const current = Array.isArray(chat.infoCards) ? chat.infoCards : []
    const infoCards = seed.infoCards === null || sameList(current, seed.infoCards)
      ? chat.infoCards
      : seed.infoCards
    if (actions === chat.actions && infoCards === chat.infoCards) return chat
    return { ...chat, actions, infoCards }
  })
  return commit(state, chats, state.commands)
}

/* ------------------------------------------------------------------ */
/* fold: command/run                                                   */
/* ------------------------------------------------------------------ */

function sameRecord(a, b) {
  return a !== undefined && a.op === b.op && a.chatId === b.chatId
    && a.actionId === b.actionId && a.orderNumber === b.orderNumber
}

/**
 * Register the click so its `command/done` can be correlated, and mark the card
 * in flight. `refresh` names no card, so it is only registered.
 */
function foldRun(state, event) {
  const data = event.data
  if (!isRecord(data) || data.name !== BOOKING_COMMAND_NAME) return state
  const commandId = safeCommandId(data.commandId)
  if (!commandId) return state
  const parsed = parseBookingCommand(data.args)
  if (parsed.ok !== true) return state
  const value = parsed.value

  const record = { op: value.op, chatId: value.chatId }
  if (typeof value.actionId === 'string') record.actionId = value.actionId
  if (typeof value.orderNumber === 'string') record.orderNumber = value.orderNumber

  const commands = sameRecord(state.commands[commandId], record)
    ? state.commands
    : { ...state.commands, [commandId]: record }

  if (record.actionId === undefined) return commit(state, state.chats, commands)

  const chats = mapChat(state.chats, record.chatId, (chat) => {
    const overlays = mapOverlay(chat.overlays, record.actionId, (overlay) => {
      if (overlay.pending.length >= MAX_PENDING) return overlay
      if (overlay.pending.some((entry) => entry.commandId === commandId)) return overlay
      return { ...overlay, pending: [...overlay.pending, { commandId, op: record.op }] }
    })
    return overlays === chat.overlays ? chat : { ...chat, overlays }
  })
  return commit(state, chats, commands)
}

/* ------------------------------------------------------------------ */
/* fold: command/done                                                  */
/* ------------------------------------------------------------------ */

/** Action ids the Host still holds a lock for, bounded and shape-checked. */
function inFlightSet(value) {
  if (!Array.isArray(value)) return null
  return new Set(value.map(safeCommandId).filter(Boolean))
}

const UNCERTAIN_OPS = new Set(['confirm', 'decline', 'withdraw', 'pick'])

function uncertaintyMessage(op) {
  return op === 'withdraw' || op === 'pick'
    ? '上次撤回可能已经发出，但还没收到结果；为避免重复撤回，请刷新或核对。'
    : '上次提交/放弃可能已经发出，但还没收到结果；为避免重复操作，请刷新核对。'
}

function uncertaintyResolved(op, overlay, actionId, actions) {
  const action = actions.find((item) => item.id === actionId)
  if (op === 'confirm' || op === 'decline') {
    return action !== undefined && action.status !== 'pending'
  }
  if (op === 'withdraw' || op === 'pick') {
    if (action?.status === 'revoked') return true
    const cancelId = overlay.withdrawal?.actionId
    const cancel = actions.find((item) => item.id === cancelId)
    return cancel !== undefined && ['done', 'cancelled', 'unknown', 'failed', 'expired'].includes(cancel.status)
  }
  return true
}

/** Release pending marks whose actionIds the Host no longer locks. */
function sweepPending(overlays, live, actions) {
  let changed = false
  const next = {}
  for (const [id, overlay] of Object.entries(overlays)) {
    if (live.has(id)) {
      next[id] = overlay
      continue
    }
    let value = overlay
    const staleWrite = [...overlay.pending].reverse().find((entry) => UNCERTAIN_OPS.has(entry.op))
    if (overlay.pending.length > 0) {
      value = { ...overlay, pending: [] }
      if (staleWrite && !uncertaintyResolved(staleWrite.op, overlay, id, actions)) {
        value.uncertain = { op: staleWrite.op, message: uncertaintyMessage(staleWrite.op) }
      } else {
        delete value.uncertain
      }
    } else if (overlay.uncertain && uncertaintyResolved(overlay.uncertain.op, overlay, id, actions)) {
      value = { ...overlay }
      delete value.uncertain
    }
    if (value !== overlay) changed = true
    next[id] = value
  }
  return changed ? next : overlays
}

/** Release every in-flight mark citing one command, across all cards. */
function dropCommand(chats, commandId) {
  let next = chats
  for (const [chatId, chat] of Object.entries(chats)) {
    const overlays = mapOverlayById(chat.overlays, (overlay) => (
      overlay.pending.some((entry) => entry.commandId === commandId)
        ? { ...overlay, pending: overlay.pending.filter((entry) => entry.commandId !== commandId) }
        : overlay
    ))
    if (overlays !== chat.overlays) next = { ...next, [chatId]: { ...chat, overlays } }
  }
  return next
}

/**
 * Apply the reported cards of a valid envelope: `refresh` replaces
 * authoritatively, anything else merges by id. Statuses are copied verbatim —
 * this never writes a terminal state the Host did not report.
 */
function mergeReported(current, envelope, op) {
  if (op === 'refresh' && Array.isArray(envelope.actions)) {
    const fresh = withoutStaleHistory(normalizeActions(envelope.actions), current)
    return sameList(current, fresh) ? current : fresh
  }
  const reported = []
  if (isRecord(envelope.action)) reported.push(envelope.action)
  if (Array.isArray(envelope.actions)) reported.push(...envelope.actions)
  return reported.length > 0 ? mergeActions(current, normalizeActions(reported)) : current
}

const SETTLED_BOOKING_STATUSES = ['revoked', 'expired', 'failed', 'cancelled']
const SETTLED_CANCEL_STATUSES = ['done', 'cancelled']

/** True for a receipt this session never showed and must not import as history. */
function isSettledReceipt(card) {
  return card.kind === 'booking'
    ? SETTLED_BOOKING_STATUSES.includes(card.status)
    : SETTLED_CANCEL_STATUSES.includes(card.status)
}

/**
 * A refresh may not import receipts this session never showed, but it must keep
 * every card already on screen current — including terminal transitions such as
 * revoked after a withdrawal. Without the second half a completed withdrawal
 * leaves "已提交" on the card forever.
 *
 * Only settled receipts are suppressed: an unseen failed/unknown cancellation
 * still has to arrive, because that is what restores retryable failure
 * semantics after a lost command/done.
 */
function withoutStaleHistory(fresh, current) {
  const known = new Set(current.map((card) => card.id))
  return fresh.filter((card) => known.has(card.id) || !isSettledReceipt(card))
}

/** Map every overlay, keeping the record when no overlay changed. */
function mapOverlayById(overlays, mutate) {
  let changed = false
  const next = {}
  for (const [id, overlay] of Object.entries(overlays)) {
    const value = mutate(overlay)
    if (value !== overlay) changed = true
    next[id] = value
  }
  return changed ? next : overlays
}

/**
 * Recover a cancel action created by a withdraw/pick whose command/done was
 * lost. Nexus copies the source booking turn_id to booking_cancel; equality
 * alone is insufficient, so only an unambiguous 1:1 turn group is auto-linked.
 */
function reconcileWithdrawals(overlays, actions) {
  let changed = false
  const next = {}
  for (const [id, overlay] of Object.entries(overlays)) {
    const op = overlay.uncertain?.op
      ?? [...overlay.pending].reverse().find((entry) => UNCERTAIN_OPS.has(entry.op))?.op
    if (overlay.kept || (op !== 'withdraw' && op !== 'pick')) {
      next[id] = overlay
      continue
    }
    const original = actions.find((item) => item.id === id && item.kind === 'booking')
    if (!original || !Number.isInteger(original.turn_id)) {
      next[id] = overlay
      continue
    }
    const relatedBookings = actions.filter((item) => item.kind === 'booking'
      && item.turn_id === original.turn_id)
    const candidates = actions.filter((item) => item.kind === 'booking_cancel'
      && item.turn_id === original.turn_id)
    // turn_id is not a unique source id. Auto-link only a 1:1 relationship;
    // same-turn multi-booking/cancel sets keep the explicit local exit instead.
    if (relatedBookings.length !== 1 || candidates.length !== 1) {
      next[id] = overlay
      continue
    }
    const cancel = candidates[0]
    const outcome = withdrawalOutcome(cancel.status)
    const withdrawal = prune({
      outcome,
      actionId: cancel.id,
      kind: cancel.kind,
      status: outcome === 'pending' ? 'running' : outcome,
      message: firstText(cancel.result, overlay.withdrawal?.message, overlay.uncertain?.message),
    })
    if (overlay.choices === undefined && sameValue(overlay.withdrawal, withdrawal)) {
      next[id] = overlay
      continue
    }
    const value = { ...overlay, withdrawal }
    delete value.choices
    next[id] = value
    changed = true
  }
  return changed ? next : overlays
}

/**
 * The note for a result that is not a version-1 envelope: its `userText` when
 * the payload is still a JSON object carrying one, otherwise the raw text —
 * always bounded and redacted, never interpreted (§7.3 fallback).
 */
function fallbackNote(text) {
  try {
    const raw = JSON.parse(text)
    if (isRecord(raw) && typeof raw.userText === 'string') {
      const userText = safeBlock(raw.userText, WIDTH_NOTE)
      if (userText) return userText
    }
  } catch {
    // not JSON: fall through to the truncated text
  }
  return safeBlock(text, WIDTH_NOTE)
}

/**
 * Settle one command against one chat.
 *
 * A valid envelope applies its structured fields; a corrupt or non-envelope
 * result leaves the card exactly as it was and keeps only a bounded, sanitized
 * note. Either way the in-flight mark is released.
 */
function settle(state, record, commandId, envelope, data) {
  const op = OPERATION_SET.has(envelope?.op) ? envelope.op : record.op
  const kind = data.kind === 'error' ? 'error' : 'success'
  const reportedChat = envelope !== null ? safeId(envelope.chatId, CHAT_ID) : ''
  const chatId = reportedChat || record.chatId
  const cancel = isRecord(envelope?.action) && envelope.action.kind === 'booking_cancel'
    ? normalizeAction(envelope.action)
    : null
  const actionId = record.actionId ?? (cancel !== null ? cancel.id : '')
  const userText = envelope !== null
    ? safeBlock(envelope.userText, WIDTH_NOTE)
    : fallbackNote(typeof data.text === 'string' ? data.text : '')
  const errorText = isRecord(envelope?.error) ? safeBlock(envelope.error.message, WIDTH_NOTE) : ''
  const receipt = isRecord(envelope?.receipt) ? envelope.receipt : null
  const receiptText = receipt !== null ? safeBlock(receipt.message, WIDTH_NOTE) : ''
  const choices = Array.isArray(envelope?.choices) ? safeRecordList(envelope.choices) : null
  const alreadyCancelled = envelope !== null
    && Object.hasOwn(envelope, 'action') && envelope.action === null
  const note = firstText(userText, errorText, receiptText)
  const live = envelope !== null ? inFlightSet(envelope.inFlight) : null

  const chats = mapChat(state.chats, chatId, (chat) => {
    // 1. cards reported by the envelope.
    const actions = envelope !== null ? mergeReported(chat.actions, envelope, op) : chat.actions

    // 2. overlay of the card the click targeted. A receipt check for an
    // internal booking_cancel belongs to the original C1's C2 overlay.
    let targetActionId = actionId
    if (op === 'check' && cancel !== null) {
      for (const [id, overlay] of Object.entries(chat.overlays)) {
        if (overlay.withdrawal?.actionId === cancel.id) {
          targetActionId = id
          break
        }
      }
    }
    const overlays = mapOverlay(chat.overlays, targetActionId, (overlay) => {
      const next = { ...overlay }
      let pending = overlay.pending.filter((entry) => entry.commandId !== commandId)
      next.pending = pending
      if (op === 'refresh') return next
      if (envelope === null) {
        if (note) next.message = note
        if (UNCERTAIN_OPS.has(op)) next.uncertain = { op, message: uncertaintyMessage(op) }
        next.lastOp = op
        return next
      }
      delete next.uncertain
      if (op === 'keep') next.kept = true
      if (choices !== null) next.choices = choices
      if (cancel !== null || alreadyCancelled) {
        delete next.choices
        if (cancel !== null) {
          const rejected = kind === 'error' && cancel.status === 'pending' && errorText !== ''
          const outcome = rejected ? 'rejected' : withdrawalOutcome(cancel.status)
          next.withdrawal = prune({
            outcome,
            actionId: cancel.id,
            kind: cancel.kind,
            status: outcome === 'rejected' ? 'failed' : outcome === 'pending' ? 'running' : outcome,
            message: note,
          })
        } else {
          next.withdrawal = prune({ outcome: 'alreadyCancelled', status: 'already_cancelled', message: note })
        }
      } else if ((op === 'withdraw' || op === 'pick') && (kind === 'error' || errorText !== '')) {
        // A refused cancellation check keeps C1 exactly as the server last
        // reported it: this fold never rewrites it to `revoked` on a guess.
        next.withdrawal = prune({ outcome: 'rejected', status: 'failed', message: firstText(errorText, userText) })
      } else if ((op === 'withdraw' || op === 'pick') && choices !== null) {
        next.withdrawal = prune({ outcome: 'pending', message: note })
      }
      if (note) next.message = note
      next.lastOp = op
      return next
    })
    const reconciled = live !== null && actionId === ''
      ? reconcileWithdrawals(chat.overlays, actions)
      : chat.overlays
    const swept = live !== null && actionId === '' ? sweepPending(reconciled, live, actions) : overlays
    const settled = swept !== chat.overlays ? swept : overlays

    if (actions === chat.actions && settled === chat.overlays) return chat
    return { ...chat, actions, overlays: settled }
  })

  const commands = settleCommands(state.commands, commandId, op === 'refresh' ? live : null, chatId)
  return commit(state, dropCommand(chats, commandId), commands)
}

/**
 * Drop the settling command, and after a refresh every command this chat still
 * claims as in flight that the Host no longer locks (a lost `command/done`).
 * A command the Host still reports survives.
 */
function settleCommands(commands, commandId, live, chatId) {
  let next = commands
  if (Object.hasOwn(next, commandId)) {
    next = Object.fromEntries(Object.entries(next).filter(([id]) => id !== commandId))
  }
  if (live === null) return next
  for (const [id, record] of Object.entries(next)) {
    if (id === commandId || record.chatId !== chatId) continue
    if (record.actionId !== undefined && live.has(record.actionId)) continue
    if (next === commands) next = { ...next }
    delete next[id]
  }
  return next
}

function foldDone(state, event) {
  const data = event.data
  if (!isRecord(data)) return state
  const commandId = safeCommandId(data.commandId)
  if (!commandId) return state
  const text = typeof data.text === 'string' ? data.text : ''
  const envelope = decodeBookingEnvelope(text)
  const record = Object.hasOwn(state.commands, commandId) ? state.commands[commandId] : undefined

  if (record === undefined) {
    // A run this unit never registered (a refused argument line, a truncated
    // prefix): still release any mark citing this exact commandId, and apply a
    // valid envelope's cards to the chat it names — with no in-flight mark to
    // settle, no overlay is written.
    let chats = dropCommand(state.chats, commandId)
    if (envelope !== null) {
      const chatId = safeId(envelope.chatId, CHAT_ID)
      const op = OPERATION_SET.has(envelope.op) ? envelope.op : ''
      chats = mapChat(chats, chatId, (chat) => {
        const actions = mergeReported(chat.actions, envelope, op)
        return actions === chat.actions ? chat : { ...chat, actions }
      })
    }
    return commit(state, chats, state.commands)
  }

  return settle(state, record, commandId, envelope, data)
}

/* ------------------------------------------------------------------ */
/* the projection unit                                                 */
/* ------------------------------------------------------------------ */

/**
 * Definition for `ctx.sessionProjections.register(bookingProjectionDefinition)`.
 * `wire.summary = false`: booking cards belong to an opened session, never to a
 * session-list summary payload.
 */
export const bookingProjectionDefinition = {
  key: BOOKING_PROJECTION_KEY,
  stateVersion: BOOKING_STATE_VERSION,
  stateSchema,
  init: (_header, _inheritedEventCount) => {
    const chats = {}
    return { chats, commands: {}, view: { v: BOOKING_PRESENTATION_VERSION, chats } }
  },
  apply: (state, event) => {
    if (!isRecord(state) || !isRecord(event)) return state
    switch (event.type) {
      case 'tool/result': return foldSeed(state, event)
      case 'command/run': return foldRun(state, event)
      case 'command/done': return foldDone(state, event)
      default: return state
    }
  },
  wire: {
    viewSchema,
    summary: false,
    view: (state) => state.view,
  },
}

/* ------------------------------------------------------------------ */
/* pure fold helpers (tests)                                           */
/* ------------------------------------------------------------------ */

/** One committed session event, shaped as the registry hands it to `apply`. */
export function bookingEvent(seq, type, data, extra = {}) {
  return { seq, time: 1_700_000_000_000 + seq, type, data, ...extra }
}

/** Fold `events` from a fresh state and return the final state. */
export function foldBookingEvents(events, options = {}) {
  const definition = options.definition ?? bookingProjectionDefinition
  let state = options.state ?? definition.init(options.header ?? {}, options.inheritedEventCount ?? 0)
  for (const event of events) state = definition.apply(state, event)
  return state
}

/** Fold step by step, including the starting state (reference-stability checks). */
export function scanBookingEvents(events, options = {}) {
  const definition = options.definition ?? bookingProjectionDefinition
  let state = options.state ?? definition.init(options.header ?? {}, options.inheritedEventCount ?? 0)
  const states = [state]
  for (const event of events) {
    state = definition.apply(state, event)
    states.push(state)
  }
  return states
}

/** The wire value of a state, exactly as the drive validates and publishes it. */
export function bookingViewOf(state, definition = bookingProjectionDefinition) {
  return definition.wire.viewSchema.parse(definition.wire.view(state))
}

/** A persisted cache row: version, watermark, detached state. */
export function bookingCheckpointRow(state, seq, definition = bookingProjectionDefinition) {
  return { ver: definition.stateVersion, seq, val: structuredClone(state) }
}

/**
 * Replay a stored suffix on top of a checkpoint row the way
 * `SessionProjectionRegistry.restore` does: a usable row must carry the current
 * `stateVersion` and a watermark that covers `baseSeq`; otherwise the log
 * refolds from `init`.
 */
export function restoreBookingState(row, events, baseSeq, definition = bookingProjectionDefinition) {
  const endSeq = events.length > 0 ? events[events.length - 1].seq : baseSeq - 1
  const usable = row !== undefined && row !== null
    && row.ver === definition.stateVersion
    && row.seq >= baseSeq - 1
    && row.seq <= endSeq
  if (!usable) {
    if (baseSeq > 0) {
      throw new Error(
        'booking projection cannot restore from this watermark: the row is missing, '
        + 'version-mismatched, or beyond the supplied log end; re-read from seq 0',
      )
    }
    return foldBookingEvents(events, { definition })
  }
  let state = definition.stateSchema.parse(row.val)
  for (let index = 0; index < events.length; index++) {
    const expected = baseSeq + index
    if (events[index].seq !== expected) throw new Error(`restore gap at seq ${expected}`)
    state = definition.apply(state, events[index])
  }
  return state
}

export {
  actionSchema as bookingActionSchema,
  infoCardSchema as bookingInfoCardSchema,
  overlaySchema as bookingOverlaySchema,
  stateSchema as bookingStateSchema,
  viewSchema as bookingViewSchema,
}

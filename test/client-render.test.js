/**
 * Render the real `client.js` card view under a stub React, without a browser.
 *
 * The plugin's client is a self-contained browser artifact, so a bad status
 * derivation cannot be caught by unit-testing the projection alone: this test
 * loads the file exactly as `window.__ModuleLoader__` would, grabs the tool
 * view it registers, and reads the rendered Chinese text back.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/** The smallest React surface the booking views use. Hooks never re-render. */
function reactStub() {
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.length > 1 ? children : children[0] ?? null },
  })
  return {
    createElement,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init ?? null }),
    useEffect: () => {},
  }
}

/** Load client.js and return the component registered for one slot key. */
function loadViews() {
  const registrations = []
  const React = reactStub()
  const window = {
    __ModuleLoader__: { load: (definition) => { window.definition = definition } },
  }
  new Function('window', 'require', source)(window, (id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })
  const plugin = window.definition.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })
  const ctx = {
    effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    locale: { register: () => () => {} },
    slots: {
      inject: (_name, register) => register(),
      register: (definition, component) => {
        registrations.push({ definition, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  const find = (key) => registrations.find((entry) => entry.definition.key === key)
  return { find, registrations }
}

/** Flatten a stub element tree into its visible strings. */
function textsOf(element) {
  const out = []
  const visit = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (typeof node === 'string' || typeof node === 'number') {
      out.push(String(node))
      return
    }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function') {
      visit(node.type(node.props))
      return
    }
    if (node.props) visit(node.props.children)
  }
  visit(element)
  return out
}

const CARD = {
  id: 'c1',
  kind: 'booking',
  status: 'done',
  summary: '室内羽毛球 · 2026-12-08 18:00-19:00',
  result: '学校页面已确认提交预约。',
  expires: Math.floor(Date.now() / 1000) + 600,
  schedule_check: { status: 'clear', message: '已核对 2026-12-08 18:00–19:00，课表中没有重叠安排。' },
}

function renderCard(overlay) {
  const { find } = loadViews()
  const view = find('eit_campus_booking_prepare')
  assert.ok(view, 'the campus booking tool registers a toolview')
  const projection = {
    chats: {
      campus: {
        actions: [{ ...CARD }],
        overlays: { c1: { pending: [], kept: false, choices: [], uncertainty: undefined, ...overlay } },
      },
    },
  }
  const element = view.component({
    ctx: { remote: { commands: { execute: async () => ({}) } } },
    phase: 'result',
    block: { meta: { v: 1, chatId: 'campus', cards: [{ ...CARD }] } },
    sessionId: 'session-1',
    useProjection: () => projection,
  })
  return textsOf(element).join(' ')
}

test('a withdrawn booking renders 已撤回 and never 已提交', () => {
  const text = renderCard({ withdrawal: { status: 'done', message: '学校已确认取消这笔预约。', actionId: 'cancel-1' }, lastOp: 'withdraw' })
  assert.match(text, /已撤回/)
  assert.doesNotMatch(text, /已提交/)
  assert.doesNotMatch(text, /有效至/, 'a settled card has no draft expiry')
  assert.doesNotMatch(text, /学校页面已确认提交预约/, 'the pre-withdrawal receipt is not repeated')
  assert.match(text, /学校已确认取消这笔预约/)
})

test('a kept booking keeps 已提交, shows the keep note and no expiry', () => {
  const text = renderCard({ kept: true, lastOp: 'keep' })
  assert.match(text, /已提交/)
  assert.match(text, /已保留/)
  assert.doesNotMatch(text, /有效至/)
})

test('a pending booking still shows its expiry and the two draft buttons', () => {
  const { find } = loadViews()
  const view = find('eit_campus_booking_prepare')
  const pending = { ...CARD, status: 'pending' }
  const projection = {
    chats: { campus: { actions: [pending], overlays: { c1: { pending: [], kept: false, choices: [], lastOp: '' } } } },
  }
  const text = textsOf(view.component({
    ctx: { remote: { commands: { execute: async () => ({}) } } },
    phase: 'result',
    block: { meta: { v: 1, chatId: 'campus', cards: [pending] } },
    sessionId: 'session-1',
    useProjection: () => projection,
  })).join(' ')
  assert.match(text, /待确认/)
  assert.match(text, /确认提交/)
  assert.match(text, /放弃/)
  assert.match(text, /有效至/)
})

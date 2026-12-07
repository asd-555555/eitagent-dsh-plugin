import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

test('the direct campus booking tool has a real toolview and a plain-language context label', () => {
  assert.match(source, /CAMPUS_BOOKING_TOOL_NAME = 'eit_campus_booking_prepare'/)
  assert.match(source, /key: CAMPUS_BOOKING_TOOL_NAME/)
  assert.match(source, /campusContextLabel: '校园预约 · 直连校方系统'/)
  assert.match(source, /campusContextLabel: 'Campus booking · direct to the school system'/)
  assert.match(source, /chatId === 'campus' \? tr\('campusContextLabel'\)/)
})

test('user-facing copy keeps internal implementation names out of the card and the settings page', () => {
  const zhBlock = source.slice(source.indexOf('const zh = {'), source.indexOf('const en = {'))
  const enBlock = source.slice(source.indexOf('const en = {'), source.indexOf('const CSS = ['))
  for (const [name, block] of [['zh', zhBlock], ['en', enBlock]]) {
    assert.ok(block.length > 0, `${name} locale block`)
    for (const jargon of ['无 chat', 'no chat', 'chat-free', 'DSH 凭据', 'DSH credential', '回退', 'fallback', 'Campus Agent', '未结算']) {
      assert.doesNotMatch(block, new RegExp(jargon), `${name} locale still says ${jargon}`)
    }
  }
})

test('the campus context still uses the existing human booking command', () => {
  assert.match(source, /'\/eit-booking refresh ' \+ chatId/)
  assert.match(source, /'\/eit-booking ' \+ op \+ ' ' \+ chatId/)
  assert.doesNotMatch(source, /eit_campus_booking_confirm/)
  assert.doesNotMatch(source, /eit_campus_cancellation_confirm/)
})

test('the configuration page exposes on-demand startup without a resident service', () => {
  assert.match(source, /campusAutoStart: source\.campusAutoStart !== false/)
  assert.match(source, /configCampusAutoStart: '调用时自动启动'/)
  assert.match(source, /configCampusAutoStart: 'Start automatically on a call'/)
  assert.match(source, /结束后仅关闭插件拉起的进程/)
  assert.match(source, /only the process this plugin started is stopped/)
  assert.match(source, /id: 'eitb-campus-auto-start'/)
})

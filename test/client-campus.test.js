import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

test('the direct campus booking tool has a real toolview and no-chat context label', () => {
  assert.match(source, /CAMPUS_BOOKING_TOOL_NAME = 'eit_campus_booking_prepare'/)
  assert.match(source, /key: CAMPUS_BOOKING_TOOL_NAME/)
  assert.match(source, /campusContextLabel: 'Campus Agent · 无 chat'/)
  assert.match(source, /campusContextLabel: 'Campus Agent · no chat'/)
  assert.match(source, /chatId === 'campus' \? tr\('campusContextLabel'\)/)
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

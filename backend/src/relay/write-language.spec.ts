import { BadRequestException } from '@nestjs/common'
import { assertWritableProse, hasChinese } from './write-language'

describe('the write-language rule', () => {
  it('lets English and German prose through', () => {
    expect(hasChinese('Login returns 404 for expired mandates')).toBe(false)
    expect(hasChinese('Anmeldung liefert 404 für abgelaufene Mandate')).toBe(false)
    // Umlauts and the sharp s are the characters most likely to be caught by a lazy "non-ASCII"
    // test, and German is a language a ticket is stored in.
    expect(hasChinese('Größe der Änderung: Straße')).toBe(false)
  })

  it('catches Chinese anywhere in the text, not only at the start', () => {
    expect(hasChinese('登录接口返回 404')).toBe(true)
    expect(hasChinese('Login returns 404 — 已经修好了')).toBe(true)
  })

  it('treats empty and absent text as nothing to refuse', () => {
    expect(hasChinese('')).toBe(false)
    expect(hasChinese(undefined)).toBe(false)
    expect(hasChinese(null)).toBe(false)
  })

  // Named all at once: an author who pasted a Chinese title *and* explanation would otherwise be sent
  // back twice for the same mistake.
  it('names every offending field in one refusal', () => {
    try {
      assertWritableProse({ title: '中文标题', description: '中文说明', ref: 'REQ-0042' })
      fail('expected the write to be refused')
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException)
      expect((e as BadRequestException).getResponse()).toMatchObject({
        fields: ['title', 'description'],
      })
    }
  })

  it('passes a write whose prose is all storable', () => {
    expect(() =>
      assertWritableProse({ title: 'Login returns 404', description: undefined }),
    ).not.toThrow()
  })
})

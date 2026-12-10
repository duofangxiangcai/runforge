import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const replace = vi.fn()
vi.mock('vue-router', () => ({ useRouter: () => ({ replace }) }))
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k }) }))

import ConnectorDoneView from './ConnectorDoneView.vue'
import { markConnectPopup } from '@/connectors/popup'

const setOpener = (value: unknown) =>
  Object.defineProperty(window, 'opener', { value, configurable: true })

afterEach(() => {
  vi.restoreAllMocks()
  replace.mockReset()
  sessionStorage.clear()
  setOpener(null)
})

describe('ConnectorDoneView', () => {
  it('in a Connect popup, tells its opener on this origin and closes', () => {
    const postMessage = vi.fn()
    setOpener({ postMessage })
    markConnectPopup()
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    mount(ConnectorDoneView)
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'connector-oauth-done' },
      window.location.origin,
    )
    expect(close).toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
  })

  it('opened any other way, it continues to the settings page', () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    const w = mount(ConnectorDoneView)
    expect(replace).toHaveBeenCalledWith('/settings')
    expect(close).not.toHaveBeenCalled()
    expect(w.get('[data-test="connector-done"]').text()).toBe('settings.connectDone')
  })
})

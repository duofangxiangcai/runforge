import { DEFAULT_PORT, listenPort } from './listen-port'

describe('listenPort', () => {
  it.each([
    [undefined, DEFAULT_PORT],
    ['', DEFAULT_PORT],
    ['  ', DEFAULT_PORT],
    ['3002', 3002],
    [' 8080 ', 8080],
    ['65535', 65535],
  ])('reads %j as %d', (raw, port) => {
    expect(listenPort(raw)).toBe(port)
  })

  it.each(['3001abc', 'abc', '0', '65536', '-1', '30.5', '/tmp/sock'])(
    'refuses %j instead of listening on a pipe path or a wrong port',
    (raw) => {
      expect(() => listenPort(raw)).toThrow('Invalid PORT value')
    },
  )
})

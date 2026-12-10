import { sha256Hex } from './sha256'

describe('sha256Hex', () => {
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

  it('hashes a string as utf8', () => {
    expect(sha256Hex('abc')).toBe(abc)
  })

  it('hashes a Buffer of the same bytes identically', () => {
    expect(sha256Hex(Buffer.from('abc'))).toBe(abc)
  })

  it('hashes non-ASCII text by its utf8 bytes', () => {
    expect(sha256Hex('é')).toBe(sha256Hex(Buffer.from([0xc3, 0xa9])))
  })
})

import { describe, expect, it, vi } from 'vitest'
import {
  MAX_FILES,
  MAX_FILE_BYTES,
  formatFileSize,
  saveBlob,
  isPreviewableImage,
  rejectPick,
} from './attachments'

const file = (name: string, size = 10) => ({ name, size })

describe('attachments — pick rules (mirror of the backend gate)', () => {
  it('accepts an ordinary file within the limits', () => {
    expect(rejectPick(file('notes.txt'), 0)).toBeNull()
    expect(rejectPick(file('shot.png', MAX_FILE_BYTES), MAX_FILES - 1)).toBeNull()
  })

  it('rejects a file past the size limit', () => {
    expect(rejectPick(file('huge.png', MAX_FILE_BYTES + 1), 0)).toEqual({
      kind: 'too-large',
      limitBytes: MAX_FILE_BYTES,
    })
  })

  it('rejects an executable or script wrapper regardless of size', () => {
    expect(rejectPick(file('payload.exe'), 0)).toEqual({ kind: 'blocked-type', extension: 'exe' })
    expect(rejectPick(file('run.sh'), 0)).toEqual({ kind: 'blocked-type', extension: 'sh' })
    expect(rejectPick(file('App.MSI'), 0)).toEqual({ kind: 'blocked-type', extension: 'msi' })
  })

  it('rejects the pick that would exceed the per-ticket count', () => {
    expect(rejectPick(file('one-too-many.txt'), MAX_FILES)).toEqual({
      kind: 'too-many',
      limit: MAX_FILES,
    })
  })

  // A file with no extension is a legitimate attachment (a log, a dump); only the named types are out.
  it('accepts a file with no extension', () => {
    expect(rejectPick(file('Makefile'), 0)).toBeNull()
  })

  // Windows opens all of these as an executable; the server refuses them, so the picker must too.
  it('rejects an executable hidden behind trailing dots, whitespace or control characters', () => {
    const blocked = { kind: 'blocked-type', extension: 'exe' }
    expect(rejectPick(file('payload.exe.'), 0)).toEqual(blocked)
    expect(rejectPick(file('payload.exe '), 0)).toEqual(blocked)
    expect(rejectPick(file('payload.exe.\u0000'), 0)).toEqual(blocked)
    expect(rejectPick(file('payload\uff0eexe'), 0)).toEqual(blocked)
  })

  it('rejects a name that reads as an executable once truncated at an embedded NUL', () => {
    expect(rejectPick(file('evil.exe\u0000.png'), 0)).toEqual({
      kind: 'blocked-type',
      extension: 'exe',
    })
    expect(isPreviewableImage('evil.exe\u0000.png')).toBe(false)
  })
})

describe('attachments — image preview', () => {
  it('treats raster formats as previewable, case-insensitively', () => {
    expect(isPreviewableImage('shot.PNG')).toBe(true)
    expect(isPreviewableImage('photo.jpeg')).toBe(true)
  })

  // Same call as the backend's: an SVG is scriptable XML, so it uploads and downloads but is never
  // rendered as a thumbnail.
  it('never treats an svg as previewable', () => {
    expect(isPreviewableImage('logo.svg')).toBe(false)
  })

  it('treats a non-image as not previewable', () => {
    expect(isPreviewableImage('trace.log')).toBe(false)
  })
})

describe('attachments — size formatting', () => {
  it('renders bytes, KB and MB at a readable precision', () => {
    expect(formatFileSize(0)).toBe('0 B')
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(2048)).toBe('2.0 KB')
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('switches to MB when the KB figure would round up to 1024.0', () => {
    expect(formatFileSize(1024 * 1024 - 1)).toBe('1.0 MB')
    expect(formatFileSize(1023 * 1024)).toBe('1023.0 KB')
  })
})

describe('saveBlob', () => {
  it('downloads the bytes under the file name and lets go of the temporary URL', () => {
    const create = vi.fn(() => 'blob:x')
    const revoke = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe('crash.png')
      expect(this.getAttribute('href')).toBe('blob:x')
    })
    const blob = new Blob(['x'])
    saveBlob(blob, 'crash.png')
    expect(create).toHaveBeenCalledWith(blob)
    expect(click).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('blob:x')
    click.mockRestore()
    vi.unstubAllGlobals()
  })
})

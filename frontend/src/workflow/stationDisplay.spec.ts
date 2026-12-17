import { describe, expect, it } from 'vitest'
import type { WorkflowDefinitionView, WorkflowDefinitionStation } from '@/workflow/contract'
import {
  isDefinedStation,
  isOffLineStation,
  orderStations,
  stationIcon,
  stationLabel,
} from './stationDisplay'

// Display-only data: the order the flow draws stations in, their icons, their names and which of
// them stand off the line. All of it comes from the line definition the engine serves.

const station = (over: Partial<WorkflowDefinitionStation> = {}): WorkflowDefinitionStation => ({
  id: 'spec',
  role: 'spec',
  mode: 'auto',
  terminal: null,
  entry: false,
  humanGate: false,
  dispatches: false,
  ...over,
})

const definition = (stations: WorkflowDefinitionStation[]): WorkflowDefinitionView => ({
  name: 'default',
  version: 1,
  entry: 'spec',
  stations,
  transitions: [],
})

const line = definition([
  station({ id: 'spec', entry: true }),
  station({ id: 'implement', dispatches: true }),
  station({ id: 'review', humanGate: true }),
  station({ id: 'done', terminal: 'success' }),
  station({ id: 'aborted', terminal: 'abort' }),
])

describe('orderStations', () => {
  it('draws the line in the definition order, whatever order the data lists it in', () => {
    expect(orderStations(line, ['review', 'spec', 'done'])).toEqual(['spec', 'review', 'done'])
  })

  it('keeps an id the definition does not name where the data first showed it, after the line', () => {
    expect(orderStations(line, ['legacy', 'spec', 'legacy', 'other'])).toEqual([
      'spec',
      'legacy',
      'other',
    ])
  })

  it('stands on the data order when there is no definition', () => {
    expect(orderStations(null, ['b', 'a', 'b'])).toEqual(['b', 'a'])
  })

  it('reads an empty list as an empty line', () => {
    expect(orderStations(line, [])).toEqual([])
  })
})

describe('stationLabel', () => {
  const t = (key: string) => `t:${key}`

  it('names a station the locale knows through the locale', () => {
    expect(stationLabel('implement', t)).toBe('t:runViews.station.implement')
  })

  it('shows an id no locale names verbatim', () => {
    expect(stationLabel('nowhere', t)).toBe('nowhere')
  })
})

describe('stationIcon', () => {
  it('picks the icon from what the definition says about the station', () => {
    expect(stationIcon(line, 'done')).toBe('CircleCheck')
    expect(stationIcon(line, 'aborted')).toBe('CircleClose')
    expect(stationIcon(line, 'review')).toBe('User')
    expect(stationIcon(line, 'spec')).toBe('Download')
    expect(stationIcon(line, 'implement')).toBe('Cpu')
  })

  it('gives a neutral icon to a station the definition does not name, and to every station without one', () => {
    expect(stationIcon(line, 'legacy')).toBe('Grid')
    expect(stationIcon(null, 'spec')).toBe('Grid')
  })
})

describe('isDefinedStation / isOffLineStation', () => {
  it('knows the stations the definition names and tells the abort terminals apart', () => {
    expect(isDefinedStation(line, 'review')).toBe(true)
    expect(isDefinedStation(line, 'legacy')).toBe(false)
    expect(isDefinedStation(null, 'spec')).toBe(false)
    expect(isOffLineStation(line, 'aborted')).toBe(true)
    expect(isOffLineStation(line, 'done')).toBe(false)
    expect(isOffLineStation(null, 'aborted')).toBe(false)
  })
})

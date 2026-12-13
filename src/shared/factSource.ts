import type { KnownFact } from './simContracts'

/** The source of a notice is evidence of what was advertised, not attendance. */
export function factSource(f: Pick<KnownFact, 'status'> & Partial<Pick<KnownFact, 'kind'>>) {
  if (f.status === 'heard') return '听说'
  if (f.kind === 'bulletin') return f.status === 'verified' ? '已核实公告' : '亲自读到公告'
  if (f.kind === 'activity') return f.status === 'verified' ? '已核实告示' : '亲自看到告示'
  return f.status === 'verified' ? '已核实' : '亲历'
}

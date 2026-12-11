import type { ClientModule } from 'claude-code'

/**
 * The overview's heatmap as a region of its own: one square a day, a column a week, Sunday on top. Hovering a
 * day writes its totals under the grid; a click posts `{ open: day }` to the hooks module, which opens the day.
 */
export type HeatmapProps = {
  /** Empty slots before the first day, so it lands on its weekday. */
  lead: number
  /** Each day in order: its key ("YYYY-MM-DD"), its fill, and the line hovering it shows. */
  cells: [string, string, string][]
  /** The open day, drawn in `selectedColor`. */
  selected: string | null
  selectedColor: string
}

type State = { hover: number | null }

/** Columns before the first week: the weekday names. */
const LEFT = 4
const WEEKDAYS = ['', 'Mon', '', 'Wed', '', 'Fri', '']
const HOVER = '#93C5FD'

const Heatmap: ClientModule<HeatmapProps, State> = (props, surface) => {
  const { Box, Text } = surface.elements
  const { lead, cells, selected, selectedColor } = props
  const weeks = Math.ceil((lead + cells.length) / 7)
  const hover = surface.state?.hover ?? null

  // The cell under a point of the region, by its index in `cells`; null off the grid.
  const at = (x: number, y: number): number | null => {
    const row = y - 1
    if (x < LEFT || row < 0 || row > 6) return null
    const slot = Math.floor((x - LEFT) / 2) * 7 + row - lead
    return slot >= 0 && slot < cells.length ? slot : null
  }

  // Set on every call, so the listener reads this call's cells; a later call replaces it.
  surface.onPointer(event => {
    const slot = at(event.x, event.y)
    if (event.type === 'down' && event.button === 'left' && slot !== null) {
      surface.post({ open: cells[slot][0] })
    } else if (event.type === 'leave') {
      if (hover !== null) surface.setState({ hover: null })
    } else if ((event.type === 'move' || event.type === 'enter') && slot !== hover) {
      surface.setState({ hover: slot })
    }
  })

  // A week holding the first of a month carries the month's name, written over the weeks after it.
  const months = Array.from({ length: LEFT + weeks * 2 }, () => ' ')
  cells.forEach(([key], n) => {
    if (!key.endsWith('-01')) return
    const name = new Date(`${key}T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
    const column = LEFT + Math.floor((lead + n) / 7) * 2
    for (let c = 0; c < name.length && column + c < months.length; c += 1) months[column + c] = name[c]
  })

  const rows = WEEKDAYS.map((name, row) => (
    <Box key={`row-${row}`} flexDirection="row" height={1}>
      <Text dimColor>{name.padEnd(LEFT)}</Text>
      {Array.from({ length: weeks }, (_, week) => {
        const slot = week * 7 + row - lead
        const cell = slot >= 0 ? cells[slot] : undefined
        if (!cell) return <Text key={`c-${week}`}>{'  '}</Text>
        const color = cell[0] === selected ? selectedColor : slot === hover ? HOVER : cell[1]
        return (
          <Text key={`c-${week}`} color={color}>
            {'■ '}
          </Text>
        )
      })}
    </Box>
  ))

  return (
    <Box flexDirection="column">
      <Text dimColor>{months.join('')}</Text>
      {rows}
      {hover !== null && cells[hover] ? (
        <Text>{cells[hover][2]}</Text>
      ) : (
        <Text dimColor>Hover a day for its total; click it to see what it went on.</Text>
      )}
    </Box>
  )
}

export default Heatmap

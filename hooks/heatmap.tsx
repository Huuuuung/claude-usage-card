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

type State = { hover: number | null; pressed?: number | null }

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

  // Set on every call, so the listener reads this call's cells; a later call replaces it. A day opens on the
  // release over the cell it was pressed on: the region holds the pointer from the press to the release, so
  // opening on the press (which reflows the pane under the pointer) could leave it held and the pane unscrollable.
  const pressed = surface.state?.pressed ?? null
  surface.onPointer(event => {
    const slot = at(event.x, event.y)
    if (event.type === 'down') {
      surface.setState({ hover, pressed: event.button === 'left' ? slot : null })
    } else if (event.type === 'up') {
      if (event.button === 'left' && slot !== null && slot === pressed) surface.post({ open: cells[slot][0] })
      surface.setState({ hover: slot, pressed: null })
    } else if (event.type === 'leave') {
      if (hover !== null) surface.setState({ hover: null, pressed })
    } else if (event.type === 'move' || event.type === 'enter') {
      if (slot !== hover) surface.setState({ hover: slot, pressed })
    }
  })

  // A week holding the first of a month carries the month's name, in a Box reaching to the next name. Every
  // name and square sits in a Box of a set width, so whatever the face, they keep to the pointer's cells.
  const marks: [number, string][] = []
  cells.forEach(([key], n) => {
    if (!key.endsWith('-01')) return
    const name = new Date(`${key}T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
    marks.push([Math.floor((lead + n) / 7), name])
  })
  const monthRow = (
    <Box flexDirection="row" height={1}>
      <Box width={LEFT + (marks[0]?.[0] ?? weeks) * 2} />
      {marks.map(([week, name], n) => (
        <Box key={`m-${week}`} width={((marks[n + 1]?.[0] ?? weeks) - week) * 2} height={1} overflow="hidden">
          <Text dimColor wrap="truncate-end">
            {name}
          </Text>
        </Box>
      ))}
    </Box>
  )

  const rows = WEEKDAYS.map((name, row) => (
    <Box key={`row-${row}`} flexDirection="row" height={1}>
      <Box width={LEFT} height={1}>
        <Text dimColor>{name}</Text>
      </Box>
      {Array.from({ length: weeks }, (_, week) => {
        const slot = week * 7 + row - lead
        const cell = slot >= 0 ? cells[slot] : undefined
        const color = !cell ? undefined : cell[0] === selected ? selectedColor : slot === hover ? HOVER : cell[1]
        return (
          <Box key={`c-${week}`} width={2} height={1}>
            {color ? <Text color={color}>■</Text> : null}
          </Box>
        )
      })}
    </Box>
  ))

  return (
    <Box flexDirection="column">
      {monthRow}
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

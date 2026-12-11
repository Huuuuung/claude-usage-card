import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderInput } from 'claude-code'

import type { DayStat, UsageData, UsageGroup, UsageMetric, UsageRange, UsageStatus, UsageTab } from '../types'

const PANE = 'usage-card'
const STORE_KEY = 'data'
const REFRESH_MS = 10 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const ACCENT = '#D97757'
const EMPTY_CELL = 'rgba(128,128,128,0.18)'
const MUTED = '#8a8a8a'
// Series colors: saturated, far-apart hues, chosen for full color vision (every pair measured well apart);
// a fixed order. Each model family keeps one: Opus orange, Fable blue, Haiku green, Sonnet yellow, Mythos magenta.
const MODEL_COLORS: Record<string, string> = {
  Opus: '#FF5A00',
  Fable: '#0047FF',
  Haiku: '#00C853',
  Sonnet: '#FFC400',
  Mythos: '#E6007E',
}
// The costliest conversations get a color each, in this order; the rest share OTHER.
const CONVERSATION_COLORS = ['#0047FF', '#FF5A00', '#00C853', '#E6007E', '#FFC400', '#00B8D9', '#7A00E6', '#8B4513']
const OTHER = '#a3a3a3'

const data = atom({ plugin: 'usage-card', key: 'data' } as const, null as UsageData | null)
const status = atom({ plugin: 'usage-card', key: 'status' } as const, { isLoading: false } as UsageStatus)
const tab = atom({ plugin: 'usage-card', key: 'tab' } as const, 'overview' as UsageTab)
const range = atom({ plugin: 'usage-card', key: 'range' } as const, '30d' as UsageRange)
const metric = atom({ plugin: 'usage-card', key: 'metric' } as const, 'cost' as UsageMetric)
const groupBy = atom({ plugin: 'usage-card', key: 'groupBy' } as const, 'model' as UsageGroup)
// The bar a click opened: a day of the trends chart, and "YYYY-MM-DD:H", an hour of a day's chart.
const openBar = atom({ plugin: 'usage-card', key: 'openBar' } as const, null as string | null)
const openHour = atom({ plugin: 'usage-card', key: 'openHour' } as const, null as string | null)
const selectedDay = atom({ plugin: 'usage-card', key: 'selectedDay' } as const, null as string | null)
// Heatmap squares by level, from no use to the most; the open day in blue. Emoji, as a Button's label is text.
const DAY_SQUARES = ['⬜', '🟨', '🟧', '🟥', '🟫']
const DAY_SELECTED = '🟦'
// The heatmap as first drawn: 12px squares 3px apart, the accent at rising strength, names in a 28px column.
const CELL = 12
const PITCH = 15
const LABEL_WIDTH = 28
const OPACITY = [0, 0.3, 0.5, 0.75, 1]
const WEEKDAY_NAMES = ['', 'Mon', '', 'Wed', '', 'Fri', '']
const SELECTED = '#3B82F6'
const isFresh = atom({ plugin: 'usage-card', key: 'isFresh' } as const, false)

// Windows names it python or py, macOS and Linux python3. Trying python first skips Windows' Microsoft Store
// python3 stub; where python is missing or Python 2, it fails and python3 runs next.
const PYTHONS = ['python', 'python3', 'py']
// Overview: all of it at a glance and one day in full. Trends (kept as 'daily'): a range, how it moved, what it went to.
const TAB_LABELS: Record<UsageTab, string> = { overview: 'Overview', daily: 'Trends' }
const TOP_CONVERSATIONS = 25

async function aggregate($: EngineInterface): Promise<string> {
  const script = `${$.plugin.root}/scripts/aggregate.py`
  let failure = 'Python 3 was not found (tried python, python3 and py)'
  for (const python of PYTHONS) {
    try {
      const ran = await $.process.run([python, script], { timeoutMs: 300_000 })
      if (ran.exitCode === 0 && ran.stdout) return ran.stdout
      failure = ran.stderr.trim().split('\n').pop() || `${python} exited ${ran.exitCode}`
    } catch {
      // Not installed under this name: try the next.
    }
  }
  throw new Error(failure)
}

async function refresh($: EngineInterface) {
  if ((await read($, status)).isLoading) return
  await update($, status, () => ({ isLoading: true }))
  try {
    const fresh = JSON.parse(await aggregate($)) as UsageData
    await update($, data, () => fresh)
    await $.store.set(STORE_KEY, fresh)
    await update($, status, () => ({ isLoading: false }))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await update($, status, () => ({ isLoading: false, error: message }))
  }
}

// Date keys are local days ("YYYY-MM-DD"); step them as UTC dates so the module's own time zone never matters.
const toTime = (key: string) => Date.parse(`${key}T00:00:00Z`)
const toKey = (time: number) => new Date(time).toISOString().slice(0, 10)
const weekday = (key: string) => new Date(toTime(key)).getUTCDay()

function rangeKeys(usage: UsageData, chosen: UsageRange): string[] {
  const end = toTime(usage.today)
  const known = Object.keys(usage.days).sort()
  const first = known.length > 0 ? toTime(known[0]) : end
  const start = chosen === '7d' ? end - 6 * DAY_MS : chosen === '30d' ? end - 29 * DAY_MS : Math.min(first, end)
  const keys: string[] = []
  for (let t = start; t <= end; t += DAY_MS) keys.push(toKey(t))
  return keys
}

const dayTokens = (day: DayStat | undefined) => (day ? day.i + day.o + day.cw : 0)
const dayCost = (day: DayStat | undefined) => day?.c ?? 0

type Summary = {
  keys: string[]
  sessions: number
  messages: number
  tokens: number
  cost: number
  activeDays: number
  peakHour: number | null
  favorite: string | null
  longest: number
  current: number
  perModel: [string, number[]][]
}

function summarize(usage: UsageData, chosen: UsageRange): Summary {
  const keys = rangeKeys(usage, chosen)
  const sessions = new Set<number>()
  const hours = new Array<number>(24).fill(0)
  const models = new Map<string, number[]>()
  let messages = 0
  let tokens = 0
  let cost = 0
  let activeDays = 0
  let longest = 0
  let run = 0
  for (const key of keys) {
    const day = usage.days[key]
    if (!day || day.m === 0) {
      run = 0
      continue
    }
    activeDays += 1
    run += 1
    longest = Math.max(longest, run)
    messages += day.m
    tokens += dayTokens(day)
    cost += dayCost(day)
    day.s.forEach(s => sessions.add(s))
    day.h.forEach((n, h) => (hours[h] += n))
    for (const [model, counts] of Object.entries(day.md)) {
      const held = models.get(model) ?? [0, 0, 0, 0, 0]
      models.set(model, held.map((n, i) => n + (counts[i] ?? 0)))
    }
  }
  // Today not used yet does not break the streak: count back from yesterday then.
  let current = 0
  let index = keys.length - 1
  if (index >= 0 && !usage.days[keys[index]]?.m) index -= 1
  while (index >= 0 && usage.days[keys[index]]?.m) {
    current += 1
    index -= 1
  }
  const peak = Math.max(...hours)
  const perModel = [...models.entries()].sort((a, b) => modelTokens(b[1]) - modelTokens(a[1]))
  return {
    keys,
    sessions: sessions.size,
    messages,
    tokens,
    cost,
    activeDays,
    peakHour: peak > 0 ? hours.indexOf(peak) : null,
    favorite: perModel.length > 0 ? perModel[0][0] : null,
    longest,
    current,
    perModel,
  }
}

const modelTokens = (counts: number[]) => counts[0] + counts[1] + counts[2]

type Conversation = {
  index: string
  title: string
  project: string
  cost: number
  tokens: number
  messages: number
  days: number
}

function conversations(usage: UsageData, keys: string[], chosen: UsageMetric): Conversation[] {
  const byIndex = new Map<string, Conversation>()
  for (const key of keys) {
    for (const [index, [cost, tokens, messages]] of Object.entries(usage.days[key]?.sc ?? {})) {
      const [title, project] = usage.sessions?.[Number(index)] ?? ['', '']
      const held = byIndex.get(index) ?? { index, title: title || 'Untitled', project, cost: 0, tokens: 0, messages: 0, days: 0 }
      held.cost += cost
      held.tokens += tokens
      held.messages += messages
      held.days += 1
      byIndex.set(index, held)
    }
  }
  const by = (c: Conversation) => (chosen === 'cost' ? c.cost : c.tokens)
  return [...byIndex.values()].sort((a, b) => by(b) - by(a) || b.cost - a.cost)
}

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text)

function modelName(model: string): string {
  const match = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(model)
  if (!match) return model
  return `${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}.${match[3]}`
}

const modelColor = (model: string) => MODEL_COLORS[modelName(model).split(' ')[0]] ?? '#7A00E6'

function fmt(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}

function usd(n: number): string {
  if (n >= 1e4) return `$${(n / 1e3).toFixed(1)}K`
  if (n >= 100) return `$${Math.round(n).toLocaleString('en-US')}`
  return `$${n.toFixed(2)}`
}

const hourLabel =(h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`

function levels(values: number[]): (v: number) => number {
  const sorted = values.filter(v => v > 0).sort((a, b) => a - b)
  const cut = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  const edges = sorted.length > 0 ? [cut(0.25), cut(0.5), cut(0.75)] : []
  return v => (v <= 0 ? 0 : 1 + edges.filter(edge => v > edge).length)
}

/** One stack of the daily chart: a model, a conversation or the rest, with its value on each day of the range. */
type Series = { label: string; color: string; values: number[] }

const dayValue = (day: DayStat | undefined, chosen: UsageMetric) => (chosen === 'cost' ? dayCost(day) : dayTokens(day))
const metricText = (n: number, chosen: UsageMetric) => (chosen === 'cost' ? usd(n) : `${fmt(n)} tokens`)

function modelSeries(usage: UsageData, keys: string[], models: string[], chosen: UsageMetric): Series[] {
  return models.map(model => ({
    label: modelName(model),
    color: modelColor(model),
    values: keys.map(key => {
      const counts = usage.days[key]?.md[model]
      return !counts ? 0 : chosen === 'cost' ? counts[4] ?? 0 : modelTokens(counts)
    }),
  }))
}

/** The costliest conversations (or the heaviest, by tokens) a color each, and the rest of every day as Other. */
function conversationSeries(usage: UsageData, keys: string[], ranked: Conversation[], chosen: UsageMetric): Series[] {
  const shown = ranked.slice(0, CONVERSATION_COLORS.length)
  const series: Series[] = shown.map((c, n) => ({
    label: c.title,
    color: CONVERSATION_COLORS[n],
    values: keys.map(key => {
      const per = usage.days[key]?.sc?.[c.index]
      return !per ? 0 : chosen === 'cost' ? per[0] : per[1]
    }),
  }))
  const rest = keys.map((key, n) =>
    Math.max(0, dayValue(usage.days[key], chosen) - series.reduce((sum, s) => sum + s.values[n], 0)),
  )
  if (rest.some(v => v > (chosen === 'cost' ? 0.005 : 0))) series.push({ label: 'Other', color: OTHER, values: rest })
  return series
}

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function barsSvg(keys: string[], series: Series[], chosen: UsageMetric): string {
  const width = 560
  const height = 190
  const left = 44
  const top = 10
  const bottom = 20
  const plot = height - top - bottom
  const slot = (width - left) / keys.length
  const bar = Math.max(1, slot * 0.7)
  const totals = keys.map((_, n) => series.reduce((sum, s) => sum + s.values[n], 0))
  // The tallest bar is the top of the scale.
  const max = Math.max(...totals, chosen === 'cost' ? 0.01 : 1)
  const axis = (v: number) => (chosen === 'cost' ? usd(v) : fmt(v))
  const parts: string[] = []
  for (const step of [0, 0.5, 1]) {
    const y = top + plot - step * plot
    parts.push(
      `<line x1="${left}" y1="${y}" x2="${width}" y2="${y}" stroke="${MUTED}" stroke-opacity="${step === 0 ? 0.4 : 0.15}"/>`,
      `<text x="${left - 6}" y="${y + 3}" font-size="10" fill="${MUTED}" text-anchor="end">${axis(max * step)}</text>`,
    )
  }
  keys.forEach((key, n) => {
    let y = top + plot
    for (const s of series) {
      const v = s.values[n]
      if (v <= 0) continue
      const h = (v / max) * plot
      y -= h
      parts.push(
        `<rect x="${(left + n * slot + (slot - bar) / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bar.toFixed(1)}" height="${h.toFixed(1)}" fill="${s.color}">` +
          `<title>${key} · ${escapeXml(s.label)}: ${metricText(v, chosen)} (day ${metricText(totals[n], chosen)})</title></rect>`,
      )
    }
  })
  parts.push(`<text x="${left}" y="${height - 4}" font-size="10" fill="${MUTED}">${keys[0]}</text>`)
  parts.push(`<text x="${width}" y="${height - 4}" font-size="10" fill="${MUTED}" text-anchor="end">${keys[keys.length - 1]}</text>`)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">${parts.join('')}</svg>`
}

// The terminal draws no Svg: a block-character heatmap and sparkline stand in.
function sparkline(usage: UsageData, keys: string[], chosen: UsageMetric): string {
  const glyphs = '▁▂▃▄▅▆▇█'
  const values = keys.slice(-60).map(key => dayValue(usage.days[key], chosen))
  const max = Math.max(1, ...values)
  return values.map(v => (v === 0 ? ' ' : glyphs[Math.min(7, Math.floor((v / max) * 7.99))])).join('')
}

type Elements = ReturnType<EngineInterface['ui']['resolve']>

/** One stack of the hour chart: who it is, its color, and its US$ by hour ("0" to "23"). */
type HourLayer = { label: string; color: string; hours: Record<string, number> }

/** A day's cost by hour, each hour's bar stacked by the layers in order, the first at the bottom. */
function hoursSvg(day: DayStat, layers: HourLayer[]): string {
  const width = 460
  const height = 84
  const left = 44
  const top = 8
  const bottom = 18
  const plot = height - top - bottom
  const slot = (width - left) / 24
  const totals = Array.from({ length: 24 }, (_, hour) => layers.reduce((sum, layer) => sum + (layer.hours[hour] ?? 0), 0))
  // The tallest bar is the top of the scale.
  const max = Math.max(...totals, 0.01)
  const parts: string[] = []
  for (const step of [0, 0.5, 1]) {
    const y = top + plot - step * plot
    parts.push(
      `<line x1="${left}" y1="${y}" x2="${width}" y2="${y}" stroke="${MUTED}" stroke-opacity="${step === 0 ? 0.4 : 0.15}"/>`,
      `<text x="${left - 6}" y="${y + 3}" font-size="10" fill="${MUTED}" text-anchor="end">${usd(max * step)}</text>`,
    )
  }
  for (let hour = 0; hour < 24; hour += 1) {
    const x = left + hour * slot + slot * 0.15
    const span = `${String(hour).padStart(2, '0')}:00–${String(hour + 1).padStart(2, '0')}:00`
    let base = top + plot
    for (const layer of layers) {
      const v = layer.hours[hour] ?? 0
      if (v <= 0) continue
      const h = (v / max) * plot
      base -= h
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${base.toFixed(1)}" width="${(slot * 0.7).toFixed(1)}" height="${h.toFixed(1)}" fill="${layer.color}">` +
          `<title>${span} · ${escapeXml(layer.label)} ${usd(v)} of ${usd(totals[hour])}, ${day.h[hour]} messages</title></rect>`,
      )
    }
    if (hour % 6 === 0) {
      parts.push(`<text x="${x.toFixed(1)}" y="${height - 4}" font-size="10" fill="${MUTED}">${hourLabel(hour)}</text>`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">${parts.join('')}</svg>`
}

/** One bar of a clickable chart: its key, its stacks bottom up, and the tick under it, if any. */
type BarColumn = { key: string; layers: { label: string; color: string; value: number }[]; tick?: string }

/**
 * A stacked bar chart whose bars are pressed, not hovered: the value axis is a picture, each bar a picture of its
 * own as the card of a plain Button (the desktop's), the ticks a picture under them. Nothing shows on a hover; a
 * press opens the bar, which the caller shows apart. All pictures are cut to whole pixels so the bars keep in line.
 */
function clickableBars(
  elements: Elements,
  id: string,
  columns: BarColumn[],
  axis: (v: number) => string,
  size: { width: number; height: number },
  open: string | null,
  press: (key: string) => unknown,
) {
  const { Box, Button } = elements
  const Svg = 'Svg' in elements ? elements.Svg : undefined
  if (!Svg) return null
  const left = 44
  const top = 8
  const tickRow = 14
  // Room under the zero line, so its label is drawn whole.
  const plot = size.height - top - 6
  const slot = Math.max(3, Math.floor((size.width - left) / Math.max(1, columns.length)))
  const bar = Math.max(2, Math.round(slot * 0.7))
  const totals = columns.map(c => c.layers.reduce((sum, layer) => sum + layer.value, 0))
  // The tallest bar is the top of the scale.
  const max = Math.max(...totals, 0.01)
  const svg = (width: number, height: number, body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">${body}</svg>`
  const grid = (width: number) =>
    [0, 0.5, 1]
      .map(step => {
        const y = top + plot - step * plot - 0.5
        return `<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="${MUTED}" stroke-opacity="${step === 0 ? 0.4 : 0.15}"/>`
      })
      .join('')
  const axisSvg = svg(
    left,
    size.height,
    [0, 0.5, 1]
      .map(step => `<text x="${left - 6}" y="${top + plot - step * plot + 3}" font-size="10" fill="${MUTED}" text-anchor="end">${axis(max * step)}</text>`)
      .join(''),
  )
  const columnSvg = (column: BarColumn, n: number) => {
    const parts = [column.key === open ? `<rect x="0" y="0" width="${slot}" height="${size.height}" fill="${SELECTED}" fill-opacity="0.14"/>` : '', grid(slot)]
    let y = top + plot
    for (const layer of column.layers) {
      if (layer.value <= 0) continue
      const h = (layer.value / max) * plot
      y -= h
      // A 1px gap of the surface on top of each segment keeps neighbours apart.
      const drawn = h > 2 ? h - 1 : h
      parts.push(`<rect x="${(slot - bar) / 2}" y="${(y + h - drawn).toFixed(1)}" width="${bar}" height="${drawn.toFixed(1)}" fill="${layer.color}"/>`)
    }
      return svg(slot, size.height, parts.join(''))
  }
  const ticksSvg = svg(
    left + slot * columns.length,
    tickRow,
    columns
      .map((column, n) => {
        if (!column.tick) return ''
        // A tick past the middle ends at its bar's right edge, so the last stays inside.
        const isLate = n > columns.length / 2
        const x = left + (isLate ? (n + 1) * slot : n * slot)
        return `<text x="${x}" y="10" font-size="9" fill="${MUTED}"${isLate ? ' text-anchor="end"' : ''}>${escapeXml(column.tick)}</text>`
      })
      .join(''),
  )
  return (
    <Box key={`${id}-chart`} flexDirection="column">
      <Box flexDirection="row">
        <Svg source={axisSvg} alt="Scale" />
        {columns.map((column, n) => (
          <Button key={`${id}-${column.key}`} plain label={`${column.key}: ${axis(totals[n])}`} onPress={() => press(column.key)}>
            <Svg source={columnSvg(column, n)} alt={column.key} />
          </Button>
        ))}
      </Box>
      {/* In a row, so the picture keeps its own width rather than stretching to the pane's. */}
      <Box flexDirection="row">
        <Svg source={ticksSvg} alt="Ticks" />
      </Box>
    </Box>
  )
}

/** What an opened bar holds, in columns: a title, its total, then each part with its value and share. */
function barDetail(
  elements: Elements,
  id: string,
  title: string,
  total: number,
  parts: { label: string; color: string; value: number }[],
  show: (v: number) => string,
  close: () => unknown,
) {
  const { Box, Text, Button } = elements
  const shown = parts.filter(part => part.value > 0).sort((a, b) => b.value - a.value)
  return (
    <Box key={`${id}-detail`} flexDirection="column" paddingX={1} borderStyle="round" borderColor={SELECTED}>
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
        <Text>
          <Text bold>{title}</Text>
          <Text dimColor>{` · ${show(total)}`}</Text>
        </Text>
        <Button key={`${id}-close`} label="✕" onPress={close} />
      </Box>
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        {shown.length === 0 ? (
          <Text dimColor>Nothing used.</Text>
        ) : (
          shown.map((part, n) => (
            // Fixed columns, so every part's value and share stand in line whatever its name's length.
            <Box key={`${id}-part-${n}`} flexDirection="row" width={44}>
              <Box width={26} overflow="hidden">
                <Text wrap="truncate-end">
                  <Text color={part.color}>■</Text> {part.label}
                </Text>
              </Box>
              <Box width={13} justifyContent="flex-end">
                <Text wrap="truncate-end">{show(part.value)}</Text>
              </Box>
              <Box width={5} justifyContent="flex-end">
                <Text dimColor>{total > 0 ? `${Math.round((part.value / total) * 100)}%` : ''}</Text>
              </Box>
            </Box>
          ))
        )}
      </Box>
    </Box>
  )
}

/** What one day went on: its totals, its hours, its models and its conversations, with a way to the days beside it. */
function drawDay(
  elements: Elements,
  usage: UsageData,
  key: string,
  open: (key: string | null) => unknown,
  group: UsageGroup,
  setGroup: (group: UsageGroup) => unknown,
  isCards: boolean,
  chartWidth: number,
  hour: string | null,
  setHour: (hour: string | null) => unknown,
) {
  const { Box, Text, Button } = elements
  const Svg = 'Svg' in elements ? elements.Svg : undefined
  const day = usage.days[key]
  const cost = dayCost(day)
  const prev = toKey(toTime(key) - DAY_MS)
  const next = toKey(toTime(key) + DAY_MS)
  const name = new Date(toTime(key)).toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  const share = (v: number) => (cost > 0 ? v / cost : 0)
  // One line of a list: its color, its name (and project, dim), its cost and its share of the day.
  const row = (rowKey: string, color: string, label: string, value: number, note?: string) => (
    <Box key={rowKey} flexDirection="row" gap={1}>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end">
          <Text color={color}>■</Text> {clip(label, 34)}
          {note ? <Text dimColor> {note}</Text> : null}
        </Text>
      </Box>
      <Box width={9} justifyContent="flex-end">
        <Text>{usd(value)}</Text>
      </Box>
      <Box width={5} justifyContent="flex-end">
        <Text dimColor>{`${(share(value) * 100).toFixed(0)}%`}</Text>
      </Box>
    </Box>
  )

  const models = Object.entries(day?.md ?? {}).sort((a, b) => (b[1][4] ?? 0) - (a[1][4] ?? 0))
  const talks = Object.entries(day?.sc ?? {}).sort((a, b) => b[1][0] - a[1][0])
  const shownTalks = talks.slice(0, 5)
  const restTalks = talks.slice(shownTalks.length).reduce((sum, [, per]) => sum + per[0], 0)
  const talkTitle = (index: string) => usage.sessions?.[Number(index)]?.[0] || 'Untitled'

  // The hour chart's stacks: each model in its color, or the day's top conversations in the colors of the list
  // under it, with what the rest cost as Other.
  const allHours: Record<string, number> = Object.fromEntries((day?.hc ?? []).map((v, hour) => [String(hour), v]))
  const layers: HourLayer[] =
    group === 'model'
      ? models.map(([model]) => ({ label: modelName(model), color: modelColor(model), hours: day?.hm?.[model] ?? {} }))
      : shownTalks.map(([index], n) => ({
          label: clip(talkTitle(index), 40),
          color: CONVERSATION_COLORS[n] ?? OTHER,
          hours: day?.hs?.[index] ?? {},
        }))
  if (group === 'conversation') {
    const rest: Record<string, number> = {}
    for (const [hour, v] of Object.entries(allHours)) {
      const left = v - layers.reduce((sum, layer) => sum + (layer.hours[hour] ?? 0), 0)
      if (left > 0.0005) rest[hour] = left
    }
    layers.push({ label: 'Other conversations', color: OTHER, hours: rest })
  }
  // Days counted before the split by hour was kept have only the totals: one stack, in the accent.
  const isSplit = group === 'model' ? day?.hm !== undefined : day?.hs !== undefined
  const shownLayers = isSplit ? layers : [{ label: 'All', color: ACCENT, hours: allHours }]

  // Compact, to sit beside the heatmap: a line of totals with the way to the days beside it, the hours, and the
  // models and conversations side by side.
  return (
    <Box key="day-detail" flexDirection="column" flexGrow={1} minWidth={44} paddingX={1} borderStyle="round" borderColor={SELECTED}>
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
        <Text>
          <Text bold>{name}</Text>
          <Text dimColor>
            {day
              ? ` · ${usd(cost)} · ${fmt(dayTokens(day))} tokens · ${day.m} messages`
              : ' · Nothing used this day.'}
          </Text>
        </Text>
        <Box flexDirection="row" gap={0}>
          <Button key="day-prev" label="‹" onPress={() => open(prev)} />
          {next <= usage.today && <Button key="day-next" label="›" onPress={() => open(next)} />}
          <Button key="day-close" label="✕" onPress={() => open(null)} />
        </Box>
      </Box>
      {day && day.m > 0 && (
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="flex-end" gap={0}>
            {(
              [
                ['model', 'Models'],
                ['conversation', 'Conversations'],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={`day-group-${value}`}
                label={label}
                variant={group === value ? 'primary' : 'secondary'}
                onPress={() => setGroup(value)}
              />
            ))}
          </Box>
          {isCards ? (
            <Box flexDirection="column">
              {clickableBars(
                elements,
                'hour',
                Array.from({ length: 24 }, (_, h) => ({
                  key: `${key}:${h}`,
                  layers: shownLayers.map(layer => ({ label: layer.label, color: layer.color, value: layer.hours[h] ?? 0 })),
                  tick: h % 6 === 0 ? hourLabel(h) : undefined,
                })),
                usd,
                { width: chartWidth, height: 76 },
                hour,
                pressed => setHour(pressed === hour ? null : pressed),
              )}
              {hour?.startsWith(`${key}:`) &&
                (() => {
                  const h = Number(hour.slice(key.length + 1))
                  const span = `${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00 · ${day.h[h]} messages`
                  return barDetail(
                    elements,
                    'hour',
                    span,
                    day.hc?.[h] ?? 0,
                    shownLayers.map(layer => ({ label: layer.label, color: layer.color, value: layer.hours[h] ?? 0 })),
                    usd,
                    () => setHour(null),
                  )
                })()}
            </Box>
          ) : Svg ? (
            <Svg source={hoursSvg(day, shownLayers)} alt={`What ${key} went on, by hour`} isInteractive />
          ) : (
            <Text color="claude">{(day.hc ?? day.h).map(v => (v > 0 ? '▇' : ' ')).join('')}</Text>
          )}
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            <Box flexDirection="column" flexGrow={1} minWidth={24}>
              {models.map(([model, counts]) => row(`day-model-${model}`, modelColor(model), modelName(model), counts[4] ?? 0))}
            </Box>
            <Box flexDirection="column" flexGrow={2} minWidth={30}>
              {shownTalks.map(([index, per], n) =>
                row(`day-conv-${index}`, CONVERSATION_COLORS[n] ?? OTHER, talkTitle(index), per[0]),
              )}
              {restTalks > 0.005 && row('day-conv-rest', OTHER, `${talks.length - shownTalks.length} more`, restTalks)}
            </Box>
          </Box>
        </Box>
      )}
    </Box>
  )
}

// About how many pixels a column of the pane is on the desktop, set low, so a chart sized by it fills most of the
// width and never runs past the edge (which would cut off the latest days).
const PX_PER_COLUMN = 7.4
// A row of text on the desktop, in pixels, and the trends chart's height.
const ROW_PX = 21
const TRENDS_CHART_HEIGHT = 190

async function drawCard($: EngineInterface, e: RenderInput) {
  const elements = $.ui.resolve(e)
  const paneColumns = (e.props as { bodyColumns?: number } | undefined)?.bodyColumns ?? 80
  const panePx = Math.round(paneColumns * PX_PER_COLUMN)
  const { Box, Text, Button } = elements
  const Svg = 'Svg' in elements ? elements.Svg : undefined
  const usage = await read($, data)
  const state = await read($, status)
  const shownTab = await read($, tab)
  const shownRange = await read($, range)

  const header = (
    <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap" gap={1}>
      <Box flexDirection="row" gap={1}>
        {(['overview', 'daily'] as const).map(name => (
          <Button
            key={`tab-${name}`}
            label={TAB_LABELS[name]}
            variant={shownTab === name ? 'primary' : 'secondary'}
            onPress={() => update($, tab, () => name)}
          />
        ))}
      </Box>
      <Box flexDirection="row" gap={1}>
        {shownTab !== 'overview' &&
          (['all', '30d', '7d'] as const).map(name => (
          <Button
            key={`range-${name}`}
            label={name === 'all' ? 'All' : name}
            variant={shownRange === name ? 'primary' : 'secondary'}
            onPress={() => update($, range, () => name)}
          />
          ))}
        <Button key="refresh" label="↻" onPress={() => refresh($)} />
      </Box>
    </Box>
  )

  const footer = (
    <Text dimColor>
      {state.isLoading
        ? 'Updating…'
        : state.error
          ? `Could not update: ${state.error}`
          : ''}
    </Text>
  )

  if (!usage) {
    return (
      <Box flexDirection="column" gap={1} padding={1}>
        {header}
        <Text dimColor>Reading your usage history…</Text>
        {footer}
      </Box>
    )
  }

  // The overview counts all of it; the range is the trends tab's.
  const summary = summarize(usage, shownTab === 'overview' ? 'all' : shownRange)
  const tile = (label: string, value: string) => (
    <Box key={`tile-${label}`} flexDirection="column" paddingX={1} paddingY={0} minWidth={16} borderStyle="round" borderDimColor>
      <Text dimColor>
        {label}
      </Text>
      <Text bold>
        {value}
      </Text>
    </Box>
  )

  if (shownTab === 'overview') {

    // The heatmap as cells that open a day: as many weeks as the pane is wide, by cost (tokens before costs).
    const byCost = summary.cost > 0
    const valueOf = (key: string) => (byCost ? dayCost(usage.days[key]) : dayTokens(usage.days[key]))
    // A 15px square takes about two of the pane's columns (an emoji Button about five).
    const firstUsed = Object.keys(usage.days).sort()[0] ?? usage.today
    // Weeks from the one holding the first day used (from its Sunday) through this one.
    const sundayOf = (key: string) => toTime(key) - weekday(key) * DAY_MS
    const weeksUsed = Math.round((sundayOf(usage.today) - sundayOf(firstUsed)) / DAY_MS / 7) + 1
    const weeks = Math.max(1, Math.min(53, weeksUsed, Math.floor((paneColumns - 6) / (e.surface === 'desktop' ? 2 : 5))))
    // Back from today to the Sunday that many weeks ago, whatever the range, so every row is one weekday.
    const shownCount = weeks * 7 - (6 - weekday(usage.today))
    const shownKeys = Array.from({ length: shownCount }, (_, n) => toKey(toTime(usage.today) - (shownCount - 1 - n) * DAY_MS))
    const level = levels(shownKeys.map(valueOf))
    // The open day: today until one is chosen; '' once the day is closed.
    const heldDay = await read($, selectedDay)
    const daySelected = heldDay === '' ? null : heldDay ?? usage.today
    const dayGroup = await read($, groupBy)
    // A row a weekday, Sunday on top, no names beside them (a name pushes its row along, as widths here are not kept), each day a plain Button whose label is a colored square: a Button's label is
    // text alone, so the color is the glyph's. The weeks start on a Sunday, so only the last week ends short.
    // On the desktop the heatmap is drawn as it first was (12px squares, 3px apart, white to the accent), a still
    // picture a square, each the card of a plain Button so a day opens on a click; names and months are pictures
    // of the same pitch, so all of it keeps one grid. Elsewhere a day is a Button labelled with an emoji square.
    const isCards = e.surface === 'desktop' && Svg !== undefined
    const weekOf = (key: string) => Math.floor(shownKeys.indexOf(key) / 7)
    const columnsShown = Math.ceil(shownKeys.length / 7)
    const fillOf = (key: string) => (key === daySelected ? SELECTED : null)
    const svg = (width: number, height: number, body: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">${body}</svg>`
    const squareSvg = (key: string) => {
      const step = level(valueOf(key))
      const fill = fillOf(key) ?? (step === 0 ? EMPTY_CELL : ACCENT)
      const opacity = fillOf(key) || step === 0 ? '' : ` fill-opacity="${OPACITY[step]}"`
      return svg(PITCH, PITCH, `<rect x="0" y="0" width="${CELL}" height="${CELL}" rx="2" fill="${fill}"${opacity}/>`)
    }
    const labelSvg = (name: string) =>
      svg(LABEL_WIDTH, PITCH, name ? `<text x="0" y="10" font-size="10" fill="${MUTED}">${name}</text>` : '')
    const monthSvg = svg(
      LABEL_WIDTH + columnsShown * PITCH,
      16,
      shownKeys
        .filter(key => key.endsWith('-01'))
        .map(key => {
          const name = new Date(toTime(key)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
          return `<text x="${LABEL_WIDTH + weekOf(key) * PITCH}" y="10" font-size="10" fill="${MUTED}">${name}</text>`
        })
        .join(''),
    )
    const legendSvg = svg(
      5 * PITCH,
      PITCH,
      [0, 1, 2, 3, 4]
        .map(step =>
          `<rect x="${step * PITCH}" y="0" width="${CELL}" height="${CELL}" rx="2" fill="${step === 0 ? EMPTY_CELL : ACCENT}"` +
          (step === 0 ? '' : ` fill-opacity="${OPACITY[step]}"`) + '/>',
        )
        .join(''),
    )
    const press = (key: string) => update($, selectedDay, () => (key === daySelected ? '' : key))
    const range = `${shownKeys[0]} – ${shownKeys[shownKeys.length - 1]}`

    const heatmapGrid = isCards && Svg ? (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Svg source={monthSvg} alt="Months" />
          </Box>
          <Box flexDirection="row">
            <Box flexDirection="column">
              {WEEKDAY_NAMES.map((name, row) => (
                <Svg key={`weekday-${row}`} source={labelSvg(name)} alt={name || 'Weekday'} />
              ))}
            </Box>
            {Array.from({ length: columnsShown }, (_, week) => (
              <Box key={`week-${week}`} flexDirection="column">
                {shownKeys.slice(week * 7, week * 7 + 7).map(key => (
                  <Button
                    key={`day-${key}`}
                    plain
                    label={`${key}: ${usd(dayCost(usage.days[key]))}, ${fmt(dayTokens(usage.days[key]))} tokens`}
                    onPress={() => press(key)}
                  >
                    <Svg source={squareSvg(key)} alt={key} />
                  </Button>
                ))}
              </Box>
            ))}
          </Box>
        </Box>
        <Box flexDirection="row" gap={1} alignItems="center">
          <Text dimColor>{range} · less</Text>
          <Svg source={legendSvg} alt="From less to more" />
          <Text dimColor>more · click a day to see what it went on</Text>
        </Box>
      </Box>
    ) : (
      <Box flexDirection="column">
        {WEEKDAY_NAMES.map((_, row) => (
          <Box key={`heat-row-${row}`} flexDirection="row">
            {shownKeys
              .filter((_, n) => n % 7 === row)
              .map(key => (
                <Button
                  key={`day-${key}`}
                  plain
                  label={key === daySelected ? DAY_SELECTED : DAY_SQUARES[level(valueOf(key))]}
                  onPress={() => press(key)}
                />
              ))}
          </Box>
        ))}
        <Text dimColor>
          {`${range} · ${DAY_SQUARES.join(' ')} less → more · rows Sun → Sat · click a day to see what it went on`}
        </Text>
      </Box>
    )

    const dayDetail = daySelected
      ? drawDay(
          elements,
          usage,
          daySelected,
          key => update($, selectedDay, () => key ?? ''),
          dayGroup,
          value => update($, groupBy, () => value),
          isCards,
          // What the pane leaves beside the heatmap, less the gap, the panel's border and padding.
          Math.max(320, Math.min(900, panePx - (LABEL_WIDTH + Math.ceil(shownKeys.length / 7) * PITCH) - 70)),
          await read($, openHour),
          value => update($, openHour, () => value),
        )
      : null
    return (
      <Box flexDirection="column" gap={1} padding={1}>
        {header}
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {tile('API cost', usd(summary.cost))}
          {tile('Total tokens', fmt(summary.tokens))}
          {tile('Sessions', fmt(summary.sessions))}
          {tile('Messages', fmt(summary.messages))}
          {tile('Peak hour', summary.peakHour === null ? '—' : hourLabel(summary.peakHour))}
          {tile('Streak', `${summary.current}d · best ${summary.longest}d`)}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" gap={2} alignItems="flex-start">
          {heatmapGrid}
          {dayDetail}
        </Box>
        {footer}
      </Box>
    )
  }

  // The trends tab: one chart, stacked by model or by conversation, of cost or tokens; the table under it follows.
  const shownMetric = await read($, metric)
  const shownGroup = await read($, groupBy)
  const barOpen = await read($, openBar)
  const total = shownMetric === 'cost' ? summary.cost : summary.tokens
  const perActiveDay = summary.activeDays > 0 ? total / summary.activeDays : 0
  const share = (v: number) => (total > 0 ? `${((v / total) * 100).toFixed(1)}%` : '—')
  const ranked = conversations(usage, summary.keys, shownMetric)
  const models = summary.perModel.map(([model]) => model)
  const series =
    shownGroup === 'model'
      ? modelSeries(usage, summary.keys, models, shownMetric)
      : conversationSeries(usage, summary.keys, ranked, shownMetric)

  const toggle = <T extends string>(prefix: string, options: [T, string][], shown: T, set: (v: T) => unknown) => (
    <Box flexDirection="row" gap={0}>
      {options.map(([value, label]) => (
        <Button
          key={`${prefix}-${value}`}
          label={label}
          variant={shown === value ? 'primary' : 'secondary'}
          onPress={() => set(value)}
        />
      ))}
    </Box>
  )

  const cell = (key: string, width: string, content: unknown) => (
    <Box key={key} width={width}>
      <Text>{content as string}</Text>
    </Box>
  )

  const head = (columns: [string, string][]) => (
    <Box flexDirection="row">
      {columns.map(([name, width]) => (
        <Box key={`head-${name}`} width={width}>
          <Text dimColor>{name}</Text>
        </Box>
      ))}
    </Box>
  )

  const modelColumns: [string, string][] = [
    ['Model', '20%'],
    ['Cost', '11%'],
    ['Share', '9%'],
    ['Tokens', '12%'],
    ['Input', '12%'],
    ['Output', '12%'],
    ['Cache write', '12%'],
    ['Cache read', '12%'],
  ]
  const conversationColumns: [string, string][] = [
    ['Conversation', '42%'],
    ['Project', '18%'],
    ['Cost', '11%'],
    ['Share', '9%'],
    ['Tokens', '11%'],
    ['Days', '9%'],
  ]
  // As many conversations as the pane's height leaves under the chart, so the tab reads without scrolling: the
  // rows above the table (tabs, the total and its toggles, the chart and its ticks, the gaps) and, while a bar is
  // open, its panel, are taken off the pane's rows; the rest fold into one line.
  const bodyRows = (e.props as { scroll?: { bodyRows?: number } } | undefined)?.scroll?.bodyRows ?? 34
  const rowsAbove = 11 + Math.ceil((TRENDS_CHART_HEIGHT + 14) / ROW_PX) + (barOpen ? 5 : 0)
  const fits = Math.max(3, Math.min(TOP_CONVERSATIONS, bodyRows - rowsAbove - 2))
  const shownConversations = ranked.slice(0, ranked.length > fits ? fits - 1 : fits)
  const rest = ranked.slice(shownConversations.length)

  const table =
    shownGroup === 'model' ? (
      <Box flexDirection="column">
        {head(modelColumns)}
        {summary.perModel.map(([model, counts]) => {
          const value = shownMetric === 'cost' ? counts[4] ?? 0 : modelTokens(counts)
          return (
            <Box key={`model-${model}`} flexDirection="row">
              <Box width={modelColumns[0][1]}>
                <Text>
                  <Text color={modelColor(model)}>■</Text> {modelName(model)}
                </Text>
              </Box>
              {[usd(counts[4] ?? 0), share(value), fmt(modelTokens(counts)), fmt(counts[0]), fmt(counts[1]), fmt(counts[2]), fmt(counts[3])].map(
                (text, n) => cell(`cell-${model}-${n}`, modelColumns[n + 1][1], text),
              )}
            </Box>
          )
        })}
      </Box>
    ) : ranked.length === 0 ? (
      <Text dimColor>No conversations in this range yet. Press ↻ to read your history again.</Text>
    ) : (
      <Box flexDirection="column">
        {head(conversationColumns)}
        {shownConversations.map((c, n) => (
          <Box key={`conv-${c.index}`} flexDirection="row">
            <Box width={conversationColumns[0][1]}>
              <Text>
                <Text color={CONVERSATION_COLORS[n] ?? OTHER}>■</Text> {clip(c.title, 44)}
              </Text>
            </Box>
            {[clip(c.project, 20), usd(c.cost), share(shownMetric === 'cost' ? c.cost : c.tokens), fmt(c.tokens), String(c.days)].map(
              (text, column) => cell(`conv-${c.index}-${column}`, conversationColumns[column + 1][1], text),
            )}
          </Box>
        ))}
        {rest.length > 0 && (
          <Text dimColor>
            {rest.length} more conversations, {usd(rest.reduce((sum, c) => sum + c.cost, 0))} together.
          </Text>
        )}
      </Box>
    )

  return (
    <Box flexDirection="column" gap={1} padding={1}>
      {header}
      <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap" gap={1}>
        <Text>
          <Text bold>{shownMetric === 'cost' ? 'Cost (USD)' : 'Tokens'}</Text>{' '}
          {shownMetric === 'cost' ? usd(summary.cost) : fmt(summary.tokens)}
          <Text dimColor>
            {` · ${shownMetric === 'cost' ? usd(perActiveDay) : fmt(perActiveDay)} an active day · ${summary.activeDays} of ${summary.keys.length} days`}
          </Text>
        </Text>
        <Box flexDirection="row" gap={1}>
          {toggle<UsageMetric>('metric', [['cost', 'Cost'], ['tokens', 'Tokens']], shownMetric, v => update($, metric, () => v))}
          {toggle<UsageGroup>(
            'group',
            [['model', 'By model'], ['conversation', 'By conversation']],
            shownGroup,
            v => update($, groupBy, () => v),
          )}
        </Box>
      </Box>
      {e.surface === 'desktop' && Svg ? (
        <Box flexDirection="column">
          {clickableBars(
            elements,
            'bar',
            summary.keys.map((key, n) => ({
              key,
              layers: series.map(s => ({ label: s.label, color: s.color, value: s.values[n] })),
              tick: n === 0 || n === summary.keys.length - 1 ? key : undefined,
            })),
            v => (shownMetric === 'cost' ? usd(v) : fmt(v)),
            { width: Math.max(420, panePx - 24), height: TRENDS_CHART_HEIGHT },
            barOpen,
            pressed => update($, openBar, held => (held === pressed ? null : pressed)),
          )}
          {barOpen &&
            summary.keys.includes(barOpen) &&
            barDetail(
              elements,
              'bar',
              new Date(toTime(barOpen)).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }),
              series.reduce((sum, s) => sum + s.values[summary.keys.indexOf(barOpen)], 0),
              series.map(s => ({ label: s.label, color: s.color, value: s.values[summary.keys.indexOf(barOpen)] })),
              v => metricText(v, shownMetric),
              () => update($, openBar, () => null),
            )}
        </Box>
      ) : Svg ? (
        <Svg
          source={barsSvg(summary.keys, series, shownMetric)}
          alt={`${shownMetric === 'cost' ? 'Cost' : 'Tokens'} per day, stacked by ${shownGroup}`}
          isInteractive
        />
      ) : (
        <Text color="claude">{sparkline(usage, summary.keys, shownMetric)}</Text>
      )}
      {table}
      <Text dimColor>
        {shownGroup === 'model'
          ? 'Tokens = input + output + cache write. Cache reads re-use earlier context and are shown apart.'
          : 'A conversation counts its subagents, and the sessions that carry it on after compaction or a resume.'}
      </Text>
      {footer}
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'usage-card',
      description: 'Show the usage stats card: sessions, tokens, streaks, heatmap and models',
    })
    const cached = (await $.store.get(STORE_KEY)) as UsageData | undefined
    if (cached?.today && !(await read($, data))) await update($, data, () => cached)
    await update($, status, held => ({ ...held, isLoading: false }))
    const isEmpty = (await $.session.messages()).length === 0
    await update($, isFresh, () => isEmpty)
    $.clock.after(1000, () => refresh($))
    $.clock.every(REFRESH_MS, () => refresh($))

    return next(e)
  })

  // The desktop's start screen draws no plugin sites, so a new conversation opens the pane with its first prompt instead.
  on('prompt.submit', async ($, e, next) => {
    if (await read($, isFresh)) {
      await update($, isFresh, () => false)
      void $.ui.open({ id: PANE, title: 'Usage' })
    }

    return next(e)
  })

  on('command.run', { command: 'usage-card' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Usage' })
    void refresh($)

    return { text: 'Usage card opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => drawCard($, e))
}

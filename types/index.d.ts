/**
 * One local day: messages, tokens (input, output, cache write, cache read), what they would cost at API prices
 * in US$, messages per hour, per model [input, output, cache write, cache read, US$], session indices.
 * Days aggregated before costs were added have no `c` and four numbers per model.
 */
export type DayStat = {
  m: number
  i: number
  o: number
  cw: number
  cr: number
  c?: number
  h: number[]
  /** US$ per hour of the day. */
  hc?: number[]
  /** US$ per hour by model and by conversation index: {owner: {hour: US$}}. */
  hm?: Record<string, Record<string, number>>
  hs?: Record<string, Record<string, number>>
  md: Record<string, number[]>
  s: number[]
  /** Per conversation, by session index: [US$, tokens, messages], subagents' work included. */
  sc?: Record<string, number[]>
}

export type UsageData = {
  generatedAt: number
  /** The local date the aggregate was made on, "YYYY-MM-DD". */
  today: string
  files: number
  days: Record<string, DayStat>
  /** By session index: [title, project]. */
  sessions?: [string, string][]
}

export type UsageStatus = { isLoading: boolean; error?: string }

export type UsageTab = 'overview' | 'daily'

/** What the daily chart measures. */
export type UsageMetric = 'cost' | 'tokens'

/** What the daily chart stacks its bars by. */
export type UsageGroup = 'model' | 'conversation'

export type UsageRange = 'all' | '30d' | '7d'

declare module 'claude-code' {
  interface PluginState {
    'usage-card': {
      data: UsageData | null
      status: UsageStatus
      tab: UsageTab
      range: UsageRange
      metric: UsageMetric
      groupBy: UsageGroup
      /** The day the heatmap opened, "YYYY-MM-DD"; null until one is chosen (today shows), "" once closed. */
      selectedDay: string | null
      /** The trends chart's opened day, "YYYY-MM-DD", or null. */
      openBar: string | null
      /** A day chart's opened hour, "YYYY-MM-DD:H", or null. */
      openHour: string | null
      /** True while the conversation has no messages: its first prompt opens the pane. */
      isFresh: boolean
    }
  }
}

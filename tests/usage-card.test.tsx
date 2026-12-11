import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'usage-card',
  component: 'Pane',
  requestId: 'usage-card',
  props: {
    title: 'Usage',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const hours = (at: number, n: number) => Array.from({ length: 24 }, (_, h) => (h === at ? n : 0))

const SAMPLE = {
  generatedAt: 0,
  today: '2026-10-22',
  files: 3,
  days: {
    '2026-10-20': { m: 10, i: 100, o: 400_000, cw: 100_000, cr: 9_000_000, c: 10.5, h: hours(21, 10), md: { 'claude-opus-5-5': [100, 400_000, 100_000, 9_000_000, 10.5] }, s: [0, 1], sc: { '0': [8, 400_000, 6], '1': [2.5, 100_100, 4] } },
    '2026-10-21': { m: 4, i: 0, o: 50_000, cw: 0, cr: 0, c: 0.5, h: hours(9, 4), md: { 'claude-sonnet-5-5': [0, 50_000, 0, 0, 0.5] }, s: [1], sc: { '1': [0.5, 50_000, 4] } },
    // Aggregated before costs were added: no c, four numbers per model.
    '2026-10-22': { m: 2, i: 0, o: 1_000, cw: 0, cr: 0, h: hours(9, 2), md: { 'claude-opus-5-5': [0, 1_000, 0, 0] }, s: [2] },
  },
  sessions: [
    ['Game trailer planning', 'Playground'],
    ['Resume and internship', 'Internship'],
    ['', 'No folder'],
  ],
}

test('the card reads the aggregate and draws both tabs on every surface', async ($, on) => {
  mock.clock(on, { now: 60_000 })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'usage-card' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: JSON.stringify(SAMPLE), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'refresh' })
    // The overview counts all of it: no range there.
    expect(await ui.find({ key: 'range-7d' })).toBeUndefined()

    expect((await ui.find({ type: 'Text', text: /^Sessions$/ }))?.text).toBe('Sessions')
    expect((await ui.find({ type: 'Text', text: /^551\.1K$/ }))?.text).toBe('551.1K')
    expect((await ui.find({ type: 'Text', text: /^\$11\.00$/ }))?.text).toBe('$11.00')
    // Today, the active days and the favorite model are the open day's, the heatmap's and the trends' to show.
    expect(await ui.find({ type: 'Text', text: /^(Today|Active days|Favorite model)$/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /^9 PM$/ }))?.text).toBe('9 PM')
    expect((await ui.find({ type: 'Text', text: /best/ }))?.text).toBe('3d · best 3d')
    expect(await ui.find({ type: 'Text', text: /Harry Potter|Cost is what/ })).toBeUndefined()

    {
      // A day of the heatmap opens under it, its hours stacked either way, steps to the day before, and closes.
      // Today is open to start with (on the first surface: a close holds for the session).
      if (surface === 'terminal') expect(await ui.find({ key: 'day-close' })).toBeDefined()
      await ui.press({ key: 'day-2026-10-20' })
      expect((await ui.find({ type: 'Text', text: /Tuesday, Oct 20, 2026/ }))?.text).toContain('Oct 20')
      expect((await ui.find({ type: 'Text', text: / · \$10\.50 · / }))?.text).toContain('10 messages')
      expect((await ui.find({ type: 'Text', text: /Game trailer planning/ }))?.text).toContain('Game trailer planning')
      expect((await ui.find({ type: 'Text', text: /^76%$/ }))?.text).toBe('76%')
      if (surface === 'desktop') {
        // A press on an hour's bar opens it under the chart, in columns; another press closes it.
        await ui.press({ key: 'hour-2026-10-20:21' })
        expect((await ui.find({ type: 'Text', text: /^21:00–22:00/ }))?.text).toContain('messages')
        await ui.press({ key: 'hour-2026-10-20:21' })
        expect(await ui.find({ type: 'Text', text: /^21:00–22:00/ })).toBeUndefined()
      }
      await ui.press({ key: 'day-group-conversation' })
      await ui.press({ key: 'day-group-model' })
      await ui.press({ key: 'day-prev' })
      expect((await ui.find({ type: 'Text', text: /Nothing used this day/ }))?.text).toContain('Nothing')
      await ui.press({ key: 'day-close' })
      expect(await ui.find({ type: 'Text', text: /Nothing used this day/ })).toBeUndefined()
      expect(await ui.find({ key: 'day-close' })).toBeUndefined()
    }

    await ui.press({ key: 'tab-daily' })
    await ui.press({ key: 'range-7d' })
    expect((await ui.find({ type: 'Text', text: /Cost \(USD\)/ }))?.text).toContain('$11.00')
    expect((await ui.find({ type: 'Text', text: /an active day/ }))?.text).toContain('3 of 7 days')
    expect((await ui.find({ type: 'Text', text: /Sonnet 5\.5/ }))?.text).toContain('Sonnet 5.5')
    expect((await ui.find({ type: 'Text', text: /^\$10\.50$/ }))?.text).toBe('$10.50')
    if (surface === 'desktop') {
      // A press on a day's bar opens it under the chart.
      await ui.press({ key: 'bar-2026-10-20' })
      expect((await ui.find({ type: 'Text', text: /^Tue, Oct 20$/ }))?.text).toBe('Tue, Oct 20')
      await ui.press({ key: 'bar-close' })
      expect(await ui.find({ type: 'Text', text: /^Tue, Oct 20$/ })).toBeUndefined()
    }
    // Opus' $10.50 of the range's $11.00.
    expect((await ui.find({ type: 'Text', text: /^95\.5%$/ }))?.text).toBe('95.5%')

    await ui.press({ key: 'group-conversation' })
    expect((await ui.find({ type: 'Text', text: /Game trailer planning/ }))?.text).toContain('Game trailer planning')
    expect((await ui.find({ type: 'Text', text: /^\$8\.00$/ }))?.text).toBe('$8.00')
    // Resume: $2.50 on one day and $0.50 on the next, 3 of the range's $11.00.
    expect((await ui.find({ type: 'Text', text: /^\$3\.00$/ }))?.text).toBe('$3.00')
    expect((await ui.find({ type: 'Text', text: /^27\.3%$/ }))?.text).toBe('27.3%')

    // By tokens the share follows tokens: Game trailer planning's 400K of 551.1K.
    await ui.press({ key: 'metric-tokens' })
    expect((await ui.find({ type: 'Text', text: /^Tokens$/ }))?.text).toBe('Tokens')
    expect((await ui.find({ type: 'Text', text: /^72\.6%$/ }))?.text).toBe('72.6%')
    await ui.press({ key: 'metric-cost' })
    await ui.press({ key: 'group-model' })
    await ui.press({ key: 'tab-overview' })
    await ui.unmount()
  }
})

test('the first prompt of a new conversation opens the pane, and only the first', async ($, on) => {
  const opened: string[] = []
  mock.clock(on, { now: 60_000 })
  mock.store(on, { data: SAMPLE })
  on('command.register', () => ({ value: { command: 'usage-card' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: [] }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(opened).toEqual([])

  await $.prompt.submit({ text: 'hello' })
  await $.prompt.submit({ text: 'again' })
  expect(opened).toEqual(['usage-card'])
})

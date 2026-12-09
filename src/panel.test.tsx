// Panel against a mock host standing in for the worker.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Detail, Item } from './protocol'

const item = (id: number, state: string, type = 'Task', extra: Partial<Item> = {}): Item => ({
  id, type, state, title: `ажил ${id}`, project: 'internom', sp: type === 'User Story' ? 2 : null, remaining: 3,
  tags: ['repo:frontend'], repo: 'frontend', changed: null, url: `https://dev.azure.com/x/${id}`, parentId: 1,
  iteration: 'internom\\бууз', currentIteration: 'internom\\бууз', iterationState: 'current', ...extra,
})
const projects = () => ({ matched: 'pid', projects: [{ id: 'pid', name: 'frontend' }] })
const titles = (view: Awaited<ReturnType<typeof mount>>) => view.findAll({ type: 'ListItem' }).map((e) => e.label)

test('branch type: feature for tasks, bugfix for bugs, hotfix for a P1 (production) bug', () => {
  assert.equal(panel.defaultKind(item(1, 'New')), 'feature')
  assert.equal(panel.defaultKind(item(2, 'New', 'Bug', { priority: 3 })), 'bugfix')
  assert.equal(panel.defaultKind(item(3, 'New', 'Bug', { priority: 1 })), 'hotfix')
})

test('focus layout: only the current sprint, Active cards first, then new work by priority', async () => {
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [
      item(10, 'Active', 'Task', { parentPriority: 2 }),
      item(11, 'New', 'Task', { parentPriority: 7 }),
      item(12, 'New', 'Task', { parentPriority: 1 }),
      item(13, 'New', 'Task', { iterationState: 'past', iteration: 'internom\\цас' }),
      item(14, 'Active', 'User Story'),
    ] } },
    settings: { listLayout: 'focus' },
    requests: { 'ado.refresh': () => ({ ok: true, message: '' }), 'ado.projects': projects },
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'In progress' }))
  assert.ok(view.find({ text: 'ажил 10' }), 'the Active task is a card')
  assert.ok(view.find({ text: 'бууз' }), 'the sprint name is in the header')
  // New work ordered by the story priority; the past-sprint item is not shown at all.
  assert.deepEqual(titles(view).slice(0, 2), ['ажил 12', 'ажил 11'])
  assert.ok(!view.find({ text: 'ажил 13' }) && !view.find({ label: 'ажил 13' }))
  assert.ok(!view.find({ text: /past|өнгөрсөн/i }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a New task opens to Start; the engineer types the branch name', async () => {
  const started: unknown[] = []
  const d: Detail = { ...item(11, 'New'), title: 'wallet - withdraw - bind data', activity: 'Frontend кодчилол', desc: 'тайлбар' }
  const host = mockHost({
    storage: { cache: { items: [{ ...item(11, 'New'), title: 'wallet - withdraw - bind data' }], at: Date.now(), error: null } },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.item': () => ({ item: d }),
      'ado.projects': projects,
      'ado.start': (input) => {
        started.push(input)
        return { ok: true, message: '#11 Active · worktree feature/wallet-withdraw-bind-data · claude started', workspaceId: 'ws' }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'wallet - withdraw - bind data' })
  assert.ok(view.find({ text: 'Only set Active' }))
  assert.ok(!view.find({ text: 'Resolve' }))
  await view.type({ label: 'Branch name' }, 'wallet-withdraw-bind-data')
  await view.press({ text: 'Activate and start agent' })
  assert.deepEqual(started[0], { id: 11, projectId: 'pid', branch: 'feature/wallet-withdraw-bind-data', agent: 'claude', base: '' })
  assert.ok(view.find({ text: /claude started/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('an Active task opens to Resolve and warns about overlapping Active tasks', async () => {
  const resolved: unknown[] = []
  const d: Detail = { ...item(10, 'Active') }
  const host = mockHost({
    storage: { cache: { items: [item(10, 'Active'), item(20, 'Active')], at: Date.now(), error: null } },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.item': () => ({ item: d }),
      'ado.projects': projects,
      'ado.resolve': (input) => {
        resolved.push(input)
        return { ok: true, message: 'ok #10 Task Resolved' }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Resolve' })
  assert.ok(view.find({ text: /1 other task is Active too/ }))
  await view.type({ label: 'Completed' }, '1.5')
  await view.type({ label: 'Token' }, '125000')
  await view.press({ text: 'Mark Resolved' })
  assert.deepEqual(resolved[0], { id: 10, hours: '1.5', build: '', token: '125000' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('next layout suggests the top New task and starts it from the card', async () => {
  const started: unknown[] = []
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [
      item(10, 'Active'),
      item(11, 'New', 'Task', { parentPriority: 5, title: 'reward pool - progress - bind data' }),
      item(12, 'New', 'Task', { parentPriority: 1, title: 'wallet - withdraw - bind data', parentTitle: 'db: wallet - withdraw' }),
    ] } },
    settings: { listLayout: 'next' },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.projects': projects,
      'ado.start': (input) => {
        started.push(input)
        return { ok: true, message: 'started' }
      },
    },
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Next up' }))
  assert.ok(view.find({ text: 'wallet - withdraw - bind data' }))
  await view.type({ label: 'Branch name' }, 'wallet-withdraw')
  await view.press({ text: 'Start with Claude' })
  assert.deepEqual(started[0], { id: 12, projectId: 'pid', branch: 'feature/wallet-withdraw', agent: 'claude' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('stories layout groups new work under its story; the layout switch saves the setting', async () => {
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [
      item(11, 'New', 'Task', { parentTitle: 'db: wallet - withdraw', parentPriority: 1 }),
      item(12, 'New', 'Task', { parentTitle: 'db: reward pool - progress', parentPriority: 2 }),
    ] } },
    settings: { listLayout: 'stories' },
    requests: { 'ado.refresh': () => ({ ok: true, message: '' }), 'ado.projects': projects },
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'db: wallet - withdraw' }))
  assert.ok(view.find({ text: 'db: reward pool - progress' }))
  await view.press({ label: 'Options' })
  await view.select({ label: 'Layout' }, 'focus')
  assert.equal(host.data().settings.listLayout, 'focus')
  assert.ok(!view.find({ text: 'db: wallet - withdraw' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('warns about more than 3 active stories and searches by #id', async () => {
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [
      item(1, 'Active', 'User Story'), item(2, 'Active', 'User Story'), item(3, 'Active', 'User Story'),
      item(4, 'Active', 'User Story', { iterationState: 'past' }),
      item(59431, 'New'), item(60000, 'New'),
    ] } },
    requests: { 'ado.refresh': () => ({ ok: true, message: '' }), 'ado.projects': projects },
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /4 active stories/ }))
  await view.type({ label: 'Search' }, '#5943')
  assert.deepEqual(titles(view).filter((t) => t?.startsWith('ажил 5') || t?.startsWith('ажил 6')), ['ажил 59431'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a P1 bug (in production, fix now) starts as a hotfix from main', async () => {
  const started: unknown[] = []
  const d: Detail = { ...item(30, 'New', 'Bug', { priority: 1 }), title: 'захиалга төлөгдөхгүй байна' }
  const host = mockHost({
    storage: { cache: { items: [d], at: Date.now(), error: null } },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.item': () => ({ item: d }),
      'ado.projects': projects,
      'ado.start': (input) => {
        started.push(input)
        return { ok: true, message: 'started' }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'захиалга төлөгдөхгүй байна' })
  assert.ok(view.find({ text: /Production fix: branch from main/ }))
  await view.type({ label: 'Branch name' }, 'order-payment')
  await view.press({ text: 'Activate and start agent' })
  assert.deepEqual(started[0], { id: 30, projectId: 'pid', branch: 'hotfix/order-payment', agent: 'claude', base: 'main' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('priority order: urgent bug, then the feature priority, then the story priority', async () => {
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [
      item(21, 'New', 'Task', { parentPriority: 1, featurePriority: 7 }),
      item(22, 'New', 'Task', { parentPriority: 5, featurePriority: 2 }),
      item(23, 'New', 'Task', { parentPriority: 2, featurePriority: 2 }),
      item(24, 'New', 'Bug', { priority: 1, featurePriority: 9 }),
    ] } },
    requests: { 'ado.refresh': () => ({ ok: true, message: '' }), 'ado.projects': projects },
  })
  const view = await mount(panel, { host })
  assert.deepEqual(titles(view).slice(0, 4), ['ажил 24', 'ажил 23', 'ажил 22', 'ажил 21'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('needs attention lists the dashboard blocks and opens an item', async () => {
  const host = mockHost({
    storage: {
      cache: { at: Date.now(), error: null, items: [item(10, 'Active')] },
      checks: { at: Date.now(), error: null, items: [
        { block: 'no-token', wiki: 'token-гүй task', label: 'No Token', fix: 'ado set 77 token=<n>', id: 77, type: 'Task', title: 'хуучин ажил', project: 'internom', detail: '' },
        { block: 'over-10h', wiki: 'өдөрт > 10 цаг', label: 'Over 10 h in one day', fix: 'split the hours', id: 78, type: 'day', title: '2026-12-01', project: null, detail: '12 h: #78 6h #79 6h' },
      ] },
    },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.projects': projects,
      'ado.item': () => ({ item: { ...item(77, 'Resolved'), title: 'хуучин ажил' } }),
    },
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Needs attention · 2' }) || view.find({ title: 'Needs attention · 2' }))
  await view.toggle({ type: 'Collapsible', title: /Needs attention/ })
  assert.ok(view.find({ text: /No Token · 1/ }))
  assert.ok(view.find({ text: 'ado set <id> token=<n>' }))
  await view.press({ label: '#77 хуучин ажил' })
  assert.ok(view.find({ text: 'Open in ADO' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a story whose tasks are all done offers Mark story Resolved', async () => {
  const sent: unknown[] = []
  const d: Detail = { ...item(40, 'Active', 'User Story'), title: 'db: бараа - ангилал', taskCount: 2, openTasks: 0 }
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [{ ...d, readyToResolve: true }] } },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.projects': projects,
      'ado.item': () => ({ item: d }),
      'ado.resolveStory': (input) => {
        sent.push(input)
        return { ok: true, message: 'ok #40 Story Resolved' }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', title: /^Stories/ })
  await view.press({ label: 'db: бараа - ангилал' })
  assert.ok(view.find({ text: /All 2 tasks are done/ }))
  await view.press({ text: 'Mark story Resolved' })
  assert.deepEqual(sent[0], { id: 40 })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a resolved task shows Finish with only the missing fields', async () => {
  const sent: unknown[] = []
  const d: Detail = { ...item(60092, 'Resolved'), activity: 'Frontend кодчилол', completed: 0, build: '3.48.2144', token: null }
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [item(60092, 'Resolved')] } },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.projects': projects,
      'ado.item': () => ({ item: d }),
      'ado.fill': (input) => {
        sent.push(input)
        return { ok: true, message: 'ok #60092 Task Resolved' }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', title: /^Resolved/ })
  await view.press({ label: 'ажил 60092' })
  assert.ok(view.find({ text: 'Finish' }))
  assert.ok(!view.find({ label: 'Build' }), 'build is already there')
  await view.type({ label: 'Completed' }, '0.5')
  await view.type({ label: 'Token' }, '80000')
  await view.press({ text: 'Save' })
  assert.deepEqual(sent[0], { id: 60092, hours: '0.5', remaining: '0', token: '80000' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('hours are always visible: Start takes the estimate, Remaining follows it', async () => {
  const started: unknown[] = []
  const d: Detail = { ...item(11, 'New'), remaining: null, estimate: null, completed: null }
  const host = mockHost({
    storage: { cache: { items: [item(11, 'New')], at: Date.now(), error: null } },
    requests: {
      'ado.refresh': () => ({ ok: true, message: '' }),
      'ado.item': () => ({ item: d }),
      'ado.projects': projects,
      'ado.activate': (input) => {
        started.push(input)
        return { ok: true, message: 'ok' }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'ажил 11' })
  assert.ok(view.find({ label: 'Original estimate' }) && view.find({ label: 'Remaining' }) && view.find({ label: 'Completed' }))
  assert.ok(view.find({ text: /No original estimate yet/ }))
  await view.type({ label: 'Original estimate' }, '3')
  assert.equal(view.find({ label: 'Remaining' })?.props.value, '3')
  await view.press({ text: 'Only set Active' })
  assert.deepEqual(started[0], { id: 11, estimate: '3', remaining: '3' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a resolved task with nothing missing shows its hours read-only', async () => {
  const d: Detail = { ...item(50, 'Resolved'), activity: 'Frontend кодчилол', estimate: 2, remaining: 0, completed: 1.25, build: '3.48.2144', token: 50000 }
  const host = mockHost({
    storage: { cache: { at: Date.now(), error: null, items: [item(50, 'Resolved')] } },
    requests: { 'ado.refresh': () => ({ ok: true, message: '' }), 'ado.projects': projects, 'ado.item': () => ({ item: d }) },
  })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', title: /^Resolved/ })
  await view.press({ label: 'ажил 50' })
  assert.ok(!view.find({ text: 'Save' }))
  assert.equal(view.find({ label: 'Completed' })?.props.value, '1.25')
  assert.equal(view.find({ label: 'Original estimate' })?.props.disabled, true)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a branch name with a banned word is flagged before Start', async () => {
  const d: Detail = { ...item(11, 'New') }
  const host = mockHost({
    storage: { cache: { items: [item(11, 'New')], at: Date.now(), error: null } },
    requests: { 'ado.refresh': () => ({ ok: true, message: '' }), 'ado.item': () => ({ item: d }), 'ado.projects': projects },
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'ажил 11' })
  await view.type({ label: 'Branch name' }, 'menu-bug')
  assert.ok(view.find({ text: /not allowed as words/ }))
  await view.type({ label: 'Branch name' }, 'exchange-rate-list')
  assert.ok(!view.find({ text: /not allowed as words/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

for (const error of ['error: no PAT: set ORCA_AZURE_DEVOPS_TOKEN', 'error: PAT rejected: check ORCA_AZURE_DEVOPS_TOKEN (expired, wrong org or missing scopes)']) {
  test(`shows the token form for "${error.slice(7, 19)}"`, async () => {
    const host = mockHost({
      storage: { cache: { items: [], at: Date.now(), error } },
      requests: { 'ado.refresh': () => ({ ok: false, message: error }) },
    })
    const view = await mount(panel, { host })
    assert.ok(view.find({ label: 'Personal access token' }))
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })
}

test('the header shows the Completed Work and burned SP, warns over 10 h, hides a stale day', async () => {
  const { localDay } = await import('./protocol')
  const base = { tasks: [], stories: [], at: Date.now(), error: null }
  const cases: [Record<string, unknown>, string | null][] = [
    [{ ...base, day: localDay(), hours: 3.5, sp: 2 }, 'Today 3.5 h · 2 SP'],
    [{ ...base, day: localDay(), hours: 10.5, sp: 0 }, 'Today 10.5 h · 0 SP'],
    [{ ...base, day: '2000-01-01', hours: 4, sp: 1 }, null],
    [{ ...base, day: localDay(), hours: 4, sp: 1, error: 'HTTP 500' }, null],
  ]
  for (const [today, text] of cases) {
    const host = mockHost({
      storage: { cache: { items: [item(1, 'Active')], at: Date.now(), error: null }, today: today as never },
      settings: { listLayout: 'focus' },
      requests: { 'ado.refresh': () => ({ ok: true, message: '' }) },
    })
    const view = await mount(panel, { host })
    const badge = view.findAll({ type: 'Badge' }).find((b) => /^Today /.test(b.text ?? ''))
    assert.equal(badge?.text ?? null, text)
    if (text && /10\.5/.test(text)) assert.equal(badge?.props.tone, 'warning')
    await view.unmount()
  }
})

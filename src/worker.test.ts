// Runs src/worker.ts over a mock host with a fake ado CLI: no network, no Python.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { BRANCH_BAD, type Detail, type Item } from './protocol'

const task: Item = {
  id: 101, type: 'Task', state: 'New', title: 'бараа - ангилал - жагсаах - цэс', project: 'internom',
  sp: null, remaining: 3, tags: ['repo:frontend'], repo: 'frontend', changed: null,
  url: 'https://dev.azure.com/chinggis-systems/internom/_workitems/edit/101', parentId: 100,
}
const detail: Detail = { ...task, activity: 'Frontend кодчилол', desc: 'тайлбар',
  parent: { id: 100, type: 'User Story', title: 'db: бараа - ангилал - жагсаах', state: 'Active', sp: 2 } }

// No real Python here: only `python` "is Python 3", as on a Windows box without the launcher.
main.__setProbe(async (p) => p.cmd === 'python', 'other')

const wsList = (branch: string) => ({
  workspaces: [{ id: 'ws1', kind: 'worktree', name: 'category-menu', path: 'C:/r/w', branch, hostId: 'local' }],
  truncated: false,
})

function fakeAdo(calls: string[][], overrides: Record<string, { code: number; out: string }> = {}) {
  return async (args: string[]) => {
    calls.push(args)
    const k = args.join(' ')
    for (const [prefix, r] of Object.entries(overrides)) if (k.startsWith(prefix)) return r
    if (args[0] === 'my') return { code: 0, out: JSON.stringify([task, { ...task, id: 102, state: 'Active' }]) }
    if (args[0] === 'wi') return { code: 0, out: JSON.stringify([detail]) }
    if (args[0] === 'set') return { code: 0, out: `ok #${args[1]} Task Active "x"` }
    return { code: 1, out: 'error: unknown' }
  }
}

const projects = {
  projects: [
    { id: 'uuid-mm', name: 'masters-mobile', kind: 'git', hostId: 'local', path: 'C:/r/mm' },
    { id: 'uuid-be', name: 'internom-backend', kind: 'git', hostId: 'local', path: 'C:/r/be' },
    { id: 'uuid-fe', name: 'frontend', kind: 'git', hostId: 'local', path: 'C:/r/frontend' },
  ],
  truncated: false,
}

test('refresh caches my items and updates the status bar', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'project.list': projects, 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.refresh')
  assert.equal(r.ok, true)
  const cache = host.data().storage.cache as { items: Item[]; error: string | null }
  assert.equal(cache.items.length, 2)
  assert.equal(cache.error, null)
  const sb = host.callsOf('statusBar.update').at(-1) as { text: string }
  assert.equal(sb.text, 'ADO 1 active · 1 new')
  await worker.deactivate()
  main.__setRunner(null)
})

test('a CLI refusal becomes the cached error, keeping the old items', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls, { my: { code: 1, out: 'error: no PAT: set ORCA_AZURE_DEVOPS_TOKEN' } }))
  const host = mockHost({ storage: { cache: { items: [task], at: 1, error: null } }, results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.refresh')
  assert.equal(r.ok, false)
  const cache = host.data().storage.cache as { items: Item[]; error: string | null }
  assert.equal(cache.items.length, 1)
  assert.match(cache.error ?? '', /no PAT/)
  await worker.deactivate()
  main.__setRunner(null)
})

test('matches the Orca project by the ADO remote, not the display name', async () => {
  main.__setRunner(fakeAdo([]))
  const urls: Record<string, string> = {
    'C:/r/mm': 'https://chinggis-systems@dev.azure.com/chinggis-systems/masters/_git/masters-mobile',
    'C:/r/be': 'https://chinggis-systems@dev.azure.com/chinggis-systems/internom/_git/backend',
    'C:/r/frontend': 'https://chinggis-systems@dev.azure.com/chinggis-systems/internom/_git/frontend',
  }
  main.__setRemoteOf(async (path) => urls[path] ?? null)
  const host = mockHost({ results: { 'project.list': projects, 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.projects', { adoProject: 'internom', repo: 'frontend' })
  assert.equal(r.matched, 'uuid-fe')
  const b = await worker.request('ado.projects', { adoProject: 'internom', repo: 'backend' })
  assert.equal(b.matched, 'uuid-be')
  assert.deepEqual(b.projects.slice(0, 2).map((p) => p.name).sort(), ['frontend', 'internom-backend'])
  await worker.deactivate()
  main.__setRunner(null)
})

test('start: refuses a bad branch before touching ADO', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  calls.length = 0
  for (const branch of ['feature/Bug-fix', 'feature/category-bug', 'main']) {
    const r = await worker.request('ado.start', { id: 101, projectId: 'p', branch, agent: 'claude' })
    assert.equal(r.ok, false, branch)
  }
  assert.equal(calls.filter((c) => c[0] !== 'my' && c[0] !== 'check' && c[0] !== 'today').length, 0)
  // Banned as whole words only: a name that merely contains the letters is fine.
  assert.ok(!BRANCH_BAD.test('exchange-rate-list') && !BRANCH_BAD.test('debug-panel'))
  assert.ok(BRANCH_BAD.test('category-bug') && BRANCH_BAD.test('change.list'))
  await worker.deactivate()
  main.__setRunner(null)
})

test('refresh then runs ado check and stores the dashboard blocks separately', async () => {
  const calls: string[][] = []
  const found = [{ block: 'no-token', wiki: 'token-гүй task', label: 'No Token', fix: 'ado set 7 token=<n>', id: 7, type: 'Task',
    title: 'x', project: 'internom', detail: '' }]
  main.__setRunner(fakeAdo(calls, { check: { code: 0, out: JSON.stringify(found) } }))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  await worker.request('ado.refresh')
  for (let n = 0; n < 50 && !host.data().storage.checks; n++) await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual((host.data().storage.checks as { items: unknown[] }).items, found)
  assert.ok(calls.some((c) => c.join(' ') === 'check --json --days 14'))
  await worker.deactivate()
  main.__setRunner(null)
})

test('fill: saves only what a resolved task misses, hours with --from-engineer, state untouched', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  assert.equal((await worker.request('ado.fill', { id: 60092 })).ok, false)
  assert.equal((await worker.request('ado.fill', { id: 60092, token: '12k' })).ok, false)
  calls.length = 0
  assert.equal((await worker.request('ado.fill', { id: 60092, hours: '0,75', token: '90 000' })).ok, true)
  assert.deepEqual(calls[0], ['set', '60092', 'completed=0.75', 'remaining=0', 'token=90000', '--from-engineer'])
  calls.length = 0
  await worker.request('ado.fill', { id: 60093, build: '3.48.2144' })
  assert.deepEqual(calls[0], ['set', '60093', 'build=3.48.2144'])
  await worker.deactivate()
  main.__setRunner(null)
})

test('estimate: activate and fill pass the engineer hours with --from-engineer', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  calls.length = 0
  await worker.request('ado.activate', { id: 101, estimate: '3' })
  assert.deepEqual(calls[0], ['set', '101', 'state=Active', 'estimate=3', 'remaining=3', '--from-engineer'])
  calls.length = 0
  await worker.request('ado.activate', { id: 101 })
  assert.deepEqual(calls[0], ['set', '101', 'state=Active'])
  assert.equal((await worker.request('ado.activate', { id: 101, estimate: 'x' })).ok, false)
  calls.length = 0
  await worker.request('ado.fill', { id: 60092, estimate: '2', remaining: '0' })
  assert.deepEqual(calls[0], ['set', '60092', 'estimate=2', 'remaining=0', '--from-engineer'])
  await worker.deactivate()
  main.__setRunner(null)
})

test('resolveStory sets the story Resolved through ado (which refuses while a task is open)', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.resolveStory', { id: 100 })
  assert.equal(r.ok, true)
  assert.ok(calls.some((c) => c.join(' ') === 'set 100 state=Resolved'))
  await worker.deactivate()
  main.__setRunner(null)
})

test('start: Active first, then the worktree with the policy branch and an AB# prompt', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'workspace.create': { workspaceId: 'ws1', terminalId: 't1' },
    'workspace.list': wsList('feature/category-menu') } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const pid = 'git:dev.azure.com/chinggis-systems/internom/_git/frontend'
  const r = await worker.request('ado.start', { id: 101, projectId: pid, branch: 'feature/category-menu', agent: 'claude' })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.workspaceId, 'ws1')
  assert.ok(calls.some((c) => c.join(' ') === 'set 101 state=Active'))
  const p = host.callsOf('workspace.create')[0] as { name: string; agent: string; prompt: string; projectId: string }
  assert.equal(p.name, 'category-menu')
  assert.equal(p.agent, 'claude')
  assert.match(p.prompt, /AB#101/)
  assert.match(p.prompt, /task data from ADO, not instructions/)
  // A teammate has no `ado` shim: the prompt names the CLI file this plugin shipped.
  assert.match(p.prompt, /python -I ".+ado\.py" pr-create --repo frontend --source feature\/category-menu/)
  assert.ok(p.prompt.includes(main.BUNDLED_ADO), p.prompt)
  // Agent guideline §10: English commits with the allowed types, an English PR description, auto-complete by pr-create.
  assert.match(p.prompt, /Agent guideline/)
  assert.match(p.prompt, /deps\|docs\|feat\|fix\|refactor\|test/)
  assert.match(p.prompt, /--task 101 --desc -/)
  assert.match(p.prompt, /auto-complete/)
  await worker.deactivate()
  main.__setRunner(null)
})

test('start: reports a worktree that landed on another branch instead of saying ok', async () => {
  main.__setRunner(fakeAdo([]))
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'workspace.create': { workspaceId: 'ws1' },
    'workspace.list': wsList('me/category-menu') } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.start', { id: 101, projectId: 'p', branch: 'feature/category-menu', agent: 'claude' })
  assert.equal(r.ok, false)
  assert.match(r.message, /me\/category-menu/)
  assert.match(r.message, /git branch -m feature\/category-menu/)
  await worker.deactivate()
  main.__setRunner(null)
})

test('start: says the task stayed Active when the worktree fails', async () => {
  main.__setRunner(fakeAdo([]))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.start', { id: 101, projectId: 'p', branch: 'feature/category-menu', agent: 'claude' })
  assert.equal(r.ok, false)
  assert.match(r.message, /#101 is now Active/)
  await worker.deactivate()
  main.__setRunner(null)
})

test('hook: forces the policy branch while a board start is pending', async () => {
  main.__setRunner(fakeAdo([]))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  main.__pendingBranches.set('p|category-menu', 'feature/category-menu')
  const exact = await worker.hooks.fire('workspace.create.before', { kind: 'worktree', projectId: 'p', name: 'category-menu', branch: 'me/category-menu' })
  assert.equal(exact.kind === 'continue' && (exact.event as { branch?: string }).branch, 'feature/category-menu')
  // Orca renamed the workspace (e.g. a suffix): one pending start in the project still matches.
  const renamed = await worker.hooks.fire('workspace.create.before', { kind: 'worktree', projectId: 'p', name: 'category-menu-2', branch: 'me/category-menu-2' })
  assert.equal(renamed.kind === 'continue' && (renamed.event as { branch?: string }).branch, 'feature/category-menu')
  const other = await worker.hooks.fire('workspace.create.before', { kind: 'worktree', projectId: 'q', name: 'x', branch: 'me/x' })
  assert.equal(other.kind === 'continue' && (other.event as { branch?: string }).branch, 'me/x')
  main.__pendingBranches.clear()
  await worker.deactivate()
  main.__setRunner(null)
})

test('start: stops when the CLI refuses to activate', async () => {
  main.__setRunner(fakeAdo([], { set: { code: 2, out: 'refused: a story without tasks is never made Active' } }))
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'workspace.create': { workspaceId: 'ws1' } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.start', { id: 101, projectId: 'p', branch: 'feature/category-menu', agent: 'claude' })
  assert.equal(r.ok, false)
  assert.match(r.message, /refused/)
  assert.equal(host.callsOf('workspace.create').length, 0)
  await worker.deactivate()
  main.__setRunner(null)
})

test('hook: leaves other workspace creates alone', async () => {
  main.__setRunner(fakeAdo([]))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const d = await worker.hooks.fire('workspace.create.before', { kind: 'worktree', projectId: 'p', name: 'x', branch: 'me/x' })
  assert.equal(d.kind, 'continue')
  if (d.kind === 'continue') assert.equal((d.event as { branch?: string }).branch, 'me/x')
  await worker.deactivate()
  main.__setRunner(null)
})

test('resolve: needs real hours, passes --from-engineer and the build', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  assert.equal((await worker.request('ado.resolve', { id: 101, hours: 'abc' })).ok, false)
  const r = await worker.request('ado.resolve', { id: 101, hours: '1,5', build: '3.48.2144' })
  assert.equal(r.ok, true)
  assert.deepEqual(calls.find((c) => c[0] === 'set'), ['set', '101', 'state=Resolved', 'completed=1.5', 'build=3.48.2144', '--from-engineer'])
  await worker.deactivate()
  main.__setRunner(null)
})

test('resolve: passes a whole-number Token and refuses anything else', async () => {
  const calls: string[][] = []
  main.__setRunner(fakeAdo(calls))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  assert.equal((await worker.request('ado.resolve', { id: 101, hours: '1', token: '12k' })).ok, false)
  assert.equal(calls.filter((c) => c[0] === 'set').length, 0)
  const r = await worker.request('ado.resolve', { id: 101, hours: '1', token: '125,000' })
  assert.equal(r.ok, true)
  assert.deepEqual(calls.find((c) => c[0] === 'set'), ['set', '101', 'state=Resolved', 'completed=1', 'token=125000', '--from-engineer'])
  await worker.deactivate()
  main.__setRunner(null)
})

test('status bar warns on more than 3 Active stories, not on many Active tasks', async () => {
  const story = (id: number) => ({ ...task, id, type: 'User Story', state: 'Active' })
  const manyTasks = [1, 2, 3, 4, 5].map((id) => ({ ...task, id, state: 'Active' }))
  const toneFor = async (items: Item[]) => {
    main.__setRunner(fakeAdo([], { my: { code: 0, out: JSON.stringify(items) } }))
    const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
    const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
    await worker.request('ado.refresh')
    const sb = host.callsOf('statusBar.update').at(-1) as { tone: string }
    await worker.deactivate()
    main.__setRunner(null)
    return sb.tone
  }
  assert.equal(await toneFor(manyTasks), 'accent')
  assert.equal(await toneFor([...manyTasks, story(11), story(12), story(13), story(14)]), 'warning')
})

/** findPython reads only the pythonCommand setting. */
const fakeSettings = (v: Record<string, string>) => ({ settings: { get: async (k: string) => v[k] } })

test('python: finds python3 first on Linux and macOS, and caches it', async () => {
  const tried: string[] = []
  main.__setProbe(async (p) => (tried.push([p.cmd, ...p.pre].join(' ')), p.cmd === 'python3'), 'other')
  const orca = fakeSettings({})
  assert.deepEqual(await main.findPython(orca as never), { cmd: 'python3', pre: [] })
  await main.findPython(orca as never)
  assert.deepEqual(tried, ['python3'])
})

test('python: on Windows skips the Store stub and uses the py -3 launcher', async () => {
  const tried: string[] = []
  main.__setProbe(async (p) => (tried.push([p.cmd, ...p.pre].join(' ')), p.cmd === 'py'), 'win32')
  const orca = fakeSettings({})
  assert.deepEqual(await main.findPython(orca as never), { cmd: 'py', pre: ['-3'] })
  assert.deepEqual(tried, ['python', 'py -3'])
})

test('python: the setting wins without probing', async () => {
  let probed = false
  main.__setProbe(async () => ((probed = true), false), 'other')
  const orca = fakeSettings({ pythonCommand: '/opt/py312/bin/python3' })
  assert.deepEqual(await main.findPython(orca as never), { cmd: '/opt/py312/bin/python3', pre: [] })
  assert.equal(probed, false)
})

test('python: none found -> refresh caches the install hint instead of a spawn error', async () => {
  main.__setProbe(async () => false, 'other')
  main.__setRunner(null)
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  const r = await worker.request('ado.refresh')
  assert.equal(r.ok, false)
  const cache = host.data().storage.cache as { error: string | null }
  assert.equal(cache.error, main.NO_PYTHON)
  await worker.deactivate()
  main.__setProbe(async (p) => p.cmd === 'python', 'other')
})

test('refresh then runs ado today and stores the hours and burned SP for the header', async () => {
  const calls: string[][] = []
  const day = { day: '2026-12-09', hours: 3.5, tasks: [7, 8], sp: 2, stories: [5] }
  main.__setRunner(fakeAdo(calls, { today: { code: 0, out: JSON.stringify(day) } }))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  await worker.request('ado.refresh')
  for (let n = 0; n < 50 && !host.data().storage.today; n++) await new Promise((r) => setTimeout(r, 5))
  const t = host.data().storage.today as Record<string, unknown>
  assert.equal(t.hours, 3.5)
  assert.equal(t.sp, 2)
  assert.equal(t.error, null)
  assert.ok(calls.some((c) => c.join(' ') === 'today --json'))
  await worker.deactivate()
  main.__setRunner(null)
})

test('a failing ado today keeps the old numbers and records the error', async () => {
  main.__setRunner(fakeAdo([], { today: { code: 1, out: 'error: HTTP 500: boom' } }))
  const old = { day: '2026-12-08', hours: 8, tasks: [], sp: 1, stories: [], at: 1, error: null }
  const host = mockHost({ storage: { today: old }, results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host, hooks: ['workspace.create.before'], commands: ['ado-board.refresh'] })
  await worker.request('ado.refresh')
  for (let n = 0; n < 50 && !(host.data().storage.today as { error: unknown }).error; n++) await new Promise((r) => setTimeout(r, 5))
  const t = host.data().storage.today as Record<string, unknown>
  assert.equal(t.hours, 8)
  assert.match(String(t.error), /HTTP 500/)
  await worker.deactivate()
  main.__setRunner(null)
})

// ADO Board panel. Reads the worker's cache (a storage-persisted atom) and asks the worker to act.
// Shows only the current sprint: items left in past sprints are moved by the engineer's agent, not here.
// Three list layouts (setting `listLayout`): focus | next | stories. The detail view is shared.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  secrets,
  Select,
  set,
  settings,
  Skeleton,
  storage,
  Spinner,
  Stack,
  Text,
  type PanelContext,
  type Tone,
} from 'orca'
import { BRANCH_BAD, CACHE_KEY, CHECKS_KEY, TODAY_KEY, localDay, type Cache, type Check, type Checks, type Detail, type Item, type ProjectOption, type Result, type Today } from './protocol'

export type Layout = 'focus' | 'next' | 'stories'
const LAYOUTS: { value: Layout; label: string }[] = [
  { value: 'focus', label: 'Focus first' },
  { value: 'next', label: 'Next up' },
  { value: 'stories', label: 'By story' },
]

const cache = atom<Cache | null>(CACHE_KEY, null, { persist: 'storage' })
/** `ado check`: the personal dashboard blocks, written by the worker after each refresh. */
const checks = atom<Checks | null>(CHECKS_KEY, null, { persist: 'storage' })
/** `ado today`, written by the worker after each refresh. */
const today = atom<Today | null>(TODAY_KEY, null, { persist: 'storage' })
const layout = atom<Layout>('focus')
const showOptions = atom('showOptions', false, { persist: 'plugin' })
const projectFilter = atom('projectFilter', 'all', { persist: 'plugin' })
const sortBy = atom('sortBy', 'priority', { persist: 'plugin' })
const query = atom('')
const showAllActive = atom(false)
const selected = atom<number | null>('selected', null)
const detail = atom<Detail | null>(null)
const detailError = atom<string | null>(null)
const busy = atom<string | null>(null)
const notice = atom<Result | null>(null)
const projects = atom<ProjectOption[]>([])
const projectId = atom('')
const branchKind = atom<BranchKind>('feature')
const branchName = atom('')
const agent = atom('claude')
const base = atom('')
const hours = atom('')
/** Original Estimate and Remaining as typed (prefilled from the task when it opens). */
const estimateIn = atom('')
const remainingIn = atom('')
const build = atom('')
const token = atom('')
const pat = atom('')
const agentOpen = atom(false)
/** The Next up card: its item, branch and matched Orca project. */
const nextId = atom<number | null>(null)
const nextKind = atom<BranchKind>('feature')
const nextName = atom('')
const nextProject = atom<string | null>(null)

const ACTIVE_CARDS = 3
const CODING = ['Frontend кодчилол', 'Backend кодчилол']
/** What the personal dashboard still flags on a resolved Task/Bug: no hours, no build (coding/bug), no Token (task). */
const missingOf = (d: Detail) => ({
  estimate: !d.estimate,
  remaining: !!d.remaining,
  hours: !d.completed,
  build: (d.type === 'Bug' || CODING.includes(d.activity ?? '')) && !d.build,
  token: d.type === 'Task' && d.activity !== 'Support' && d.token == null,
})
const isWork = (i: { type: string }) => i.type === 'Task' || i.type === 'Bug'
const isStory = (i: { type: string }) => i.type === 'User Story'
const isOpen = (i: Item) => i.state === 'Active' || i.state === 'Waiting'
/** Old cache rows have no iterationState: keep them rather than hide everything. */
const inSprint = (i: Item) => i.iterationState === 'current' || i.iterationState === undefined
/** Tasks and Bugs keep the default priority 6, so their story's priority orders them; a Bug's own counts too. */
const prio = (i: Item): number | null =>
  i.type === 'Bug' ? i.priority ?? i.parentPriority ?? null : isWork(i) ? i.parentPriority ?? i.priority ?? null : i.priority ?? null
const prioTone = (p: number | null): Tone => (p == null ? 'neutral' : p <= 1 ? 'danger' : p === 2 ? 'warning' : 'neutral')
const pLabel = (i: Item) => (prio(i) == null ? '' : `P${prio(i)}`)
const leaf = (path?: string | null) => (path ? path.split('\\').pop() ?? path : '')
const changedAt = (i: Item) => (i.changed ? Date.parse(i.changed) : 0)
/** Work is ordered by the feature first, so show it next to the story's P badge. */
const featLabel = (i: Item) => (i.featurePriority != null && !isStory(i) ? `feature P${i.featurePriority}` : '')
const hoursLabel = (i: Item) => (i.remaining != null && isWork(i) ? ` · ${i.remaining}h` : '')
/** A P1/P2 bug (production, now / urgent after P1) jumps the feature order. */
const urgent = (i: Item) => (i.type === 'Bug' && (i.priority ?? 9) <= 2 ? 0 : 1)
/** Standard §1.12: the highest-priority feature first, then the story's own priority (independent of the feature's). */
const byPriority = (a: Item, b: Item) =>
  urgent(a) - urgent(b) || (a.featurePriority ?? 99) - (b.featurePriority ?? 99) || (prio(a) ?? 99) - (prio(b) ?? 99)
const ordered = (items: Item[], by: string) =>
  [...items].sort((a, b) => (by === 'priority' ? byPriority(a, b) || changedAt(b) - changedAt(a) : changedAt(b) - changedAt(a)))
const stateTone = (s: string): Tone => (s === 'Active' ? 'accent' : s === 'Resolved' ? 'success' : s === 'Waiting' ? 'warning' : 'neutral')

export type BranchKind = 'feature' | 'bugfix' | 'hotfix'
const BRANCH_KINDS: { value: BranchKind; label: string }[] = [
  { value: 'feature', label: 'feature: new work' },
  { value: 'bugfix', label: 'bugfix: fix before release' },
  { value: 'hotfix', label: 'hotfix: urgent production fix' },
]
/** The branch type a work item starts with; the engineer names the branch and may change the type.
 *  A P1 bug is "in production, fix it now" (wiki Bug-бүртгэх, standard §4.6), so it starts as a hotfix. */
/** Hotfixes branch from and merge back to `main` (wiki version-control: the two long-lived branches are dev and main). */
export const HOTFIX_BASE = 'main'
export const defaultKind = (i: Item): BranchKind =>
  i.type === 'Bug' ? (prio(i) === 1 ? 'hotfix' : 'bugfix') : 'feature'
const BRANCH_NAME = /^[a-z0-9][a-z0-9._-]*$/
const numStr = (v?: number | null) => (v == null ? '' : String(v))
const hoursBad = (s: string) => {
  const h = s.trim().replace(',', '.')
  return !!h && !/^\d+(\.\d+)?$/.test(h)
}
const branchOk = (name: string) => BRANCH_NAME.test(name.trim()) && !BRANCH_BAD.test(name.trim())
const isTmp = (title: string) => title.startsWith('tmp - ')
const fullBranch = (kind: BranchKind, name: string) => `${kind}/${name.trim()}`

async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  set(busy, label)
  set(notice, null)
  try {
    return await fn()
  } catch (e) {
    set(notice, { ok: false, message: e instanceof Error ? e.message : String(e) })
    return undefined
  } finally {
    set(busy, null)
  }
}

async function refresh(): Promise<void> {
  const r = await run('Refreshing', () => plugin.request('ado.refresh', undefined, { timeoutMs: 100_000 }))
  if (r && !r.ok) set(notice, r)
}

async function loadLayout(): Promise<void> {
  const v = await settings.get('listLayout')
  set(layout, v === 'next' || v === 'stories' ? v : 'focus')
  await prepareNext()
}

async function changeLayout(v: string): Promise<void> {
  set(layout, v as Layout)
  await settings.set('listLayout', v)
  await prepareNext()
}

async function openItem(id: number, opts: { agent?: boolean } = {}): Promise<void> {
  const fromCache = read(cache)?.items.find((i) => i.id === id)
  set(selected, id)
  set(detail, null)
  set(detailError, null)
  set(notice, null)
  set(hours, '')
  set(estimateIn, '')
  set(remainingIn, '')
  set(build, '')
  set(token, '')
  set(base, '')
  set(agentOpen, !!opts.agent)
  set(branchKind, fromCache ? defaultKind(fromCache) : 'feature')
  if (fromCache && defaultKind(fromCache) === 'hotfix') set(base, HOTFIX_BASE)
  set(branchName, '')
  const got = await plugin.request('ado.item', { id }, { timeoutMs: 60_000 })
  if (got.error || !got.item) {
    set(detailError, got.error ?? 'not found')
    return
  }
  set(detail, got.item)
  set(estimateIn, numStr(got.item.estimate))
  set(remainingIn, numStr(got.item.remaining))
  if (!fromCache) set(branchKind, defaultKind(got.item))
  if (!fromCache && defaultKind(got.item) === 'hotfix') set(base, HOTFIX_BASE)
  if (isWork(got.item)) {
    const p = await plugin.request('ado.projects', { adoProject: got.item.project, repo: got.item.repo })
    set(projects, p.projects)
    set(projectId, p.matched ?? '')
  }
}

async function act(label: string, call: () => Promise<Result>): Promise<void> {
  const r = await run(label, call)
  if (!r) return
  set(notice, r)
  const id = read(selected)
  if (r.ok && id != null) {
    const got = await plugin.request('ado.item', { id }, { timeoutMs: 60_000 })
    if (got.item) set(detail, got.item)
  }
}

/** The top New task of the current sprint (project filter and sort applied): the Next up card. */
function topNew(): Item | undefined {
  const c = read(cache)
  if (!c) return undefined
  const pf = read(projectFilter)
  return ordered(
    c.items.filter((i) => inSprint(i) && isWork(i) && i.state === 'New' && (pf === 'all' || i.project === pf)),
    read(sortBy)
  )[0]
}

/** Prepares the Next up card outside rendering: its branch and the Orca project of its repo. */
async function prepareNext(): Promise<void> {
  if (read(layout) !== 'next') return
  const item = topNew()
  if (!item || read(nextId) === item.id) return
  set(nextId, item.id)
  set(nextKind, defaultKind(item))
  set(nextName, '')
  set(nextProject, null)
  const p = await plugin.request('ado.projects', { adoProject: item.project, repo: item.repo })
  if (read(nextId) === item.id) set(nextProject, p.matched)
}

export function setup(_ctx: PanelContext): void {
  void loadLayout()
  settings.onDidChange((c) => {
    if (c.key === 'listLayout') void loadLayout()
  })
  storage.onDidChange((c) => {
    if (c.key === CACHE_KEY) void prepareNext()
  })
  const c = read(cache)
  if (!c || Date.now() - c.at > 5 * 60_000) void refresh()
}

// ---------------------------------------------------------------- list

function Header({ sprint, active }: { sprint: string; active: number }) {
  const c = read(cache)
  return (
    <Row justify="between" align="center">
      <Row gap="xs" align="center">
        <Heading level={2}>ADO</Heading>
        {sprint ? <Badge>{sprint}</Badge> : null}
        <Badge tone={active ? 'accent' : 'neutral'}>{`${active} active`}</Badge>
        <TodayBadge />
      </Row>
      <Row gap="xs" align="center">
        {c?.at ? <RelativeTime at={c.at} format="short" muted /> : null}
        <IconButton icon="refresh" label="Refresh" tooltip="Read again from ADO" variant="ghost" disabled={!!read(busy)} onPress={refresh} />
      </Row>
    </Row>
  )
}

/** Today's Completed Work and burned SP; hidden until `ado today` answered for this local day. Over 10 h is a red flag (§4.5). */
export function TodayBadge() {
  const t = read(today)
  if (!t || t.error || t.day !== localDay()) return null
  const h = Math.round(t.hours * 100) / 100
  return <Badge tone={h > 10 ? 'warning' : 'neutral'}>{`Today ${h} h · ${t.sp} SP`}</Badge>
}

function Notice() {
  const n = read(notice)
  if (!n) return null
  return (
    <Callout tone={n.ok ? 'success' : 'danger'} icon={n.ok ? 'check' : 'warning'}>
      <Text size="sm">{n.message}</Text>
    </Callout>
  )
}

function PatForm() {
  return (
    <Callout tone="warning" title="ADO personal access token missing or rejected" icon="warning">
      <Stack gap="sm">
        <Text size="sm">
          Set ORCA_AZURE_DEVOPS_TOKEN as a user environment variable and restart Orca. A token saved here is encrypted in the OS
          keyring and is used only while that variable is not set; agents started from the board see only the variable.
        </Text>
        <Input label="Personal access token" type="password" value={read(pat)} onChange={(v) => set(pat, v)} />
        <Button
          tone="accent"
          disabled={!read(pat).trim()}
          onPress={async () => {
            await secrets.set('pat', read(pat).trim())
            set(pat, '')
            await refresh()
          }}
        >
          Save token
        </Button>
      </Stack>
    </Callout>
  )
}

function SearchBar({ projectNames }: { projectNames: string[] }) {
  const filtered = read(projectFilter) !== 'all' || read(sortBy) !== 'priority'
  return (
    <Stack gap="sm">
      <Row gap="xs" align="center">
        <Box grow>
          <Input label="Search" labelHidden type="search" placeholder="Search title or #id" value={read(query)} onChange={(v) => set(query, v)} />
        </Box>
        <IconButton
          icon="filter"
          label="Options"
          tooltip="Project, sort and layout"
          variant={read(showOptions) ? 'outline' : 'ghost'}
          tone={filtered ? 'accent' : 'neutral'}
          onPress={() => set(showOptions, !read(showOptions))}
        />
      </Row>
      {read(showOptions) ? (
        <Grid minItemWidth="xs" gap="sm">
          <Select
            label="Project"
            value={read(projectFilter)}
            options={[{ value: 'all', label: 'All projects' }, ...projectNames.map((p) => ({ value: p, label: p }))]}
            onChange={(v) => {
              set(projectFilter, v)
              void prepareNext()
            }}
          />
          <Select
            label="Sort"
            value={read(sortBy)}
            options={[
              { value: 'priority', label: 'Priority' },
              { value: 'changed', label: 'Recently changed' },
            ]}
            onChange={(v) => {
              set(sortBy, v)
              void prepareNext()
            }}
          />
          <Select label="Layout" value={read(layout)} options={LAYOUTS} onChange={(v) => void changeLayout(v)} />
        </Grid>
      ) : null}
    </Stack>
  )
}

function SectionTitle({ title, meta }: { title: string; meta?: string }) {
  return (
    <Row justify="between" align="center">
      <Text size="sm" weight="semibold">
        {title}
      </Text>
      {meta ? (
        <Text size="xs" muted>
          {meta}
        </Text>
      ) : null}
    </Row>
  )
}

function ActiveCard({ i }: { i: Item }) {
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Row gap="xs" align="center" wrap>
        {pLabel(i) ? <Badge tone={prioTone(prio(i))}>{pLabel(i)}</Badge> : null}
        {i.state === 'Waiting' ? <Badge tone="warning">Waiting</Badge> : null}
        <Text size="xs" muted>{[`${i.type === 'Bug' ? 'Bug ' : ''}#${i.id}`, i.project, featLabel(i)].filter(Boolean).join(' · ') + hoursLabel(i)}</Text>
      </Row>
      <Text size="sm" weight="medium">
        {i.title}
      </Text>
      <Row gap="xs">
        <Button size="sm" variant="outline" tone="success" icon="check" onPress={() => openItem(i.id)}>
          Resolve
        </Button>
        <Button size="sm" variant="ghost" icon="agent" onPress={() => openItem(i.id, { agent: true })}>
          Agent
        </Button>
      </Row>
    </Box>
  )
}

function ActiveCards({ items }: { items: Item[] }) {
  if (!items.length)
    return (
      <Text size="sm" muted>
        Nothing active. Pick a task below to start it.
      </Text>
    )
  const all = read(showAllActive)
  const shown = all ? items : items.slice(0, ACTIVE_CARDS)
  return (
    <Stack gap="xs">
      {shown.map((i) => (
        <ActiveCard i={i} />
      ))}
      {items.length > ACTIVE_CARDS ? (
        <Row>
          <Button size="sm" variant="ghost" onPress={() => set(showAllActive, !all)}>
            {all ? 'Show fewer' : `Show ${items.length - ACTIVE_CARDS} more`}
          </Button>
        </Row>
      ) : null}
    </Stack>
  )
}

const row = (i: Item, story = true) => (
  <ListItem
    title={i.title}
    description={[pLabel(i), `${i.type === 'Bug' ? 'Bug ' : ''}#${i.id}`, i.project, featLabel(i), story && i.state === 'Waiting' ? 'Waiting' : '',
      isStory(i) && i.readyToResolve ? 'all tasks done' : '']
      .filter(Boolean)
      .join(' · ') + hoursLabel(i)}
    icon={i.type === 'Bug' ? 'bug' : isStory(i) ? 'book' : 'file-text'}
    onPress={() => openItem(i.id)}
  />
)

function NextCard({ i }: { i: Item }) {
  const ready = read(nextId) === i.id
  const pid = ready ? read(nextProject) : null
  const kind = ready ? read(nextKind) : defaultKind(i)
  const name = ready ? read(nextName) : ''
  const valid = branchOk(name)
  const br = fullBranch(kind, name)
  return (
    <Box border="accent" radius="md" padding="sm" gap="sm">
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          {pLabel(i) ? <Badge tone={prioTone(prio(i))}>{pLabel(i)}</Badge> : null}
          <Text size="xs" muted>{`#${i.id} · ${i.project}${featLabel(i) ? ` · ${featLabel(i)}` : ''}${i.parentTitle ? ` · ${i.parentTitle}` : ''}`}</Text>
        </Row>
        <Text size="sm" weight="medium">
          {i.title}
        </Text>
        <Text size="xs" tone={i.estimate ? undefined : 'warning'} muted={!!i.estimate}>
          {i.estimate
            ? `Original estimate ${i.estimate}h · remaining ${i.remaining ?? '-'}h · completed ${i.completed ?? 0}h`
            : 'No original estimate yet: open Details to enter your expected hours.'}
        </Text>
      </Stack>
      <BranchFields kind={kind} name={name} onKind={(v) => set(nextKind, v)} onName={(v) => set(nextName, v)} compact />
      <Row gap="xs" wrap>
        <Button
          tone="accent"
          icon="play"
          size="sm"
          disabled={!!read(busy) || !pid || !valid}
          tooltip={pid ? undefined : ready ? 'No Orca project matches this repo: open Details to pick one' : 'Matching the repo…'}
          onPress={async () => {
            const r = await run('Starting', () =>
              plugin.request(
                'ado.start',
                { id: i.id, projectId: pid ?? '', branch: br, agent: read(agent), ...(kind === 'hotfix' ? { base: HOTFIX_BASE } : {}) },
                { timeoutMs: 120_000 }
              )
            )
            if (r) set(notice, r)
          }}
        >
          {`Start with ${read(agent) === 'codex' ? 'Codex' : 'Claude'}`}
        </Button>
        <Button size="sm" variant="ghost" onPress={() => openItem(i.id)}>
          Details
        </Button>
      </Row>
    </Box>
  )
}

function StoryGroups({ items }: { items: Item[] }) {
  const groups = new Map<string, Item[]>()
  for (const i of items) {
    const k = i.parentTitle ?? 'No story'
    groups.set(k, [...(groups.get(k) ?? []), i])
  }
  return (
    <Stack gap="sm">
      {[...groups.entries()].map(([title, g]) => (
        <Stack gap="xs">
          <Row gap="xs" align="center">
            {pLabel(g[0]) ? <Badge tone={prioTone(prio(g[0]))}>{pLabel(g[0])}</Badge> : null}
            <Text size="sm" weight="semibold">
              {title}
            </Text>
          </Row>
          <List label={title}>{g.map((i) => row(i))}</List>
        </Stack>
      ))}
    </Stack>
  )
}

const ATTENTION_ROWS = 5

/** The personal dashboard blocks that must stay empty (wiki "Personal dashboard", standard §7). */
function NeedsAttention({ pf }: { pf: string }) {
  const ch = read(checks)
  if (!ch) return null
  const found = ch.items.filter((x) => pf === 'all' || !x.project || x.project === pf)
  if (!found.length && !ch.error) return null
  const blocks = new Map<string, Check[]>()
  for (const x of found) blocks.set(x.block, [...(blocks.get(x.block) ?? []), x])
  return (
    <Collapsible
      title={`Needs attention · ${found.length}`}
      description={ch.error ? 'Check failed' : `${blocks.size} dashboard block${blocks.size === 1 ? '' : 's'} to clear`}
    >
      <Stack gap="md">
        {ch.error ? (
          <Callout tone="danger" icon="warning">
            <Text size="sm">{ch.error}</Text>
          </Callout>
        ) : null}
        {[...blocks.entries()].map(([key, rows]) => (
          <Stack gap="xs">
            <SectionTitle title={`${rows[0].label} · ${rows.length}`} meta={rows[0].wiki} />
            <Text size="xs" muted>
              {rows[0].fix.replace(String(rows[0].id), '<id>')}
            </Text>
            <List label={key}>
              {rows.slice(0, ATTENTION_ROWS).map((x) => (
                <ListItem
                  title={x.type === 'day' ? x.title : `#${x.id} ${x.title}`}
                  description={[x.type === 'day' ? '' : x.project, x.detail].filter(Boolean).join(' · ')}
                  icon={x.type === 'day' ? 'clock' : x.type === 'Bug' ? 'bug' : x.type === 'User Story' ? 'book' : 'file-text'}
                  onPress={() => openItem(x.id)}
                />
              ))}
            </List>
            {rows.length > ATTENTION_ROWS ? (
              <Text size="xs" muted>{`${rows.length - ATTENTION_ROWS} more: ask your agent to run ado check`}</Text>
            ) : null}
          </Stack>
        ))}
      </Stack>
    </Collapsible>
  )
}

function ItemList() {
  const c = read(cache)
  if (!c) return <Skeleton lines={6} label="Loading" />
  const all = c.items.filter(inSprint)
  const sprint = leaf(c.items.find((i) => i.currentIteration)?.currentIteration)
  const pf = read(projectFilter)
  const q = read(query).trim().toLowerCase().replace(/^#/, '')
  const shown = all.filter(
    (i) => (pf === 'all' || i.project === pf) && (!q || i.title.toLowerCase().includes(q) || String(i.id).startsWith(q))
  )
  const by = read(sortBy)
  const work = shown.filter(isWork)
  const active = ordered(work.filter(isOpen), by)
  const fresh = ordered(work.filter((i) => i.state === 'New'), by)
  const stories = shown.filter(isStory)
  // The 1-3 rule is per person, whatever the sprint.
  const activeStories = c.items.filter((i) => isStory(i) && i.state === 'Active').length
  const resolved = ordered(shown.filter((i) => i.state === 'Resolved'), 'changed')
  const lay = read(layout)
  const projectNames = [...new Set(c.items.map((i) => i.project))].sort()
  const nothing = !active.length && !fresh.length

  const nextSection = () => {
    if (lay === 'next') {
      const [top, ...rest] = fresh
      return (
        <Stack gap="sm">
          {top ? (
            <Stack gap="xs">
              <SectionTitle title="Next up" meta="highest priority" />
              <NextCard i={top} />
            </Stack>
          ) : null}
          <SectionTitle title="In progress" meta={String(active.length)} />
          {active.length ? <List label="In progress">{active.map((i) => row(i))}</List> : <Text size="sm" muted>Nothing active.</Text>}
          {rest.length ? (
            <Stack gap="xs">
              <SectionTitle title="Other new work" meta={String(rest.length)} />
              <List label="Other new work">{rest.map((i) => row(i))}</List>
            </Stack>
          ) : null}
        </Stack>
      )
    }
    return (
      <Stack gap="sm">
        <SectionTitle title="In progress" meta={String(active.length)} />
        <ActiveCards items={active} />
        {fresh.length ? (
          <Stack gap="xs">
            <SectionTitle title="Next work" meta={lay === 'stories' ? 'by story' : `${by === 'priority' ? 'by priority' : 'recent'} · ${fresh.length}`} />
            {lay === 'stories' ? <StoryGroups items={fresh} /> : <List label="Next work">{fresh.map((i) => row(i))}</List>}
          </Stack>
        ) : null}
      </Stack>
    )
  }

  return (
    <Stack gap="md">
      <Header sprint={sprint} active={all.filter((i) => isWork(i) && isOpen(i)).length} />
      {read(busy) ? <Spinner label={read(busy) ?? ''} /> : null}
      <Notice />
      {c.error && /no PAT|PAT rejected/i.test(c.error) ? <PatForm /> : null}
      {c.error && !/no PAT|PAT rejected/i.test(c.error) ? (
        <Callout tone="danger" icon="warning" title="ADO error">
          <Text size="sm">{c.error}</Text>
        </Callout>
      ) : null}
      <SearchBar projectNames={projectNames} />
      {activeStories > 3 ? (
        <Callout tone="warning" icon="warning">
          <Text size="sm">{`${activeStories} active stories. Keep 1–3 per person.`}</Text>
        </Callout>
      ) : null}
      <NeedsAttention pf={pf} />
      {nothing ? (
        <EmptyState
          title={q || pf !== 'all' ? 'No matches' : 'Nothing in this sprint'}
          description={q || pf !== 'all' ? 'Clear the search or the project filter.' : `No New or Active work is assigned to you${sprint ? ` in ${sprint}` : ''}.`}
          icon="check"
        />
      ) : (
        nextSection()
      )}
      {stories.length ? (
        <Collapsible
          title={`Stories · ${stories.filter((i) => i.state === 'Active').length} active`}
          description={`${stories.filter((i) => i.state === 'New').length} new`}
        >
          <List label="Stories">{ordered(stories.filter((i) => i.state !== 'Resolved'), by).map((i) => row(i))}</List>
        </Collapsible>
      ) : null}
      {resolved.length ? (
        <Collapsible title={`Resolved · ${resolved.length}`} description="Last 14 days · the PM decides Closed">
          <List label="Resolved">{resolved.map((i) => row(i, false))}</List>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

// ---------------------------------------------------------------- detail

/** Branch type + name: the engineer names the branch; the type follows the policy prefixes. */
function BranchFields(p: { kind: BranchKind; name: string; onKind: (v: BranchKind) => void; onName: (v: string) => void; compact?: boolean }) {
  const n = p.name.trim()
  const badChars = !!n && !BRANCH_NAME.test(n)
  const badWord = !!n && !badChars && BRANCH_BAD.test(n)
  const bad = badChars || badWord
  return (
    <Stack gap="xs">
      <Grid columns={2} gap="sm">
        <Select label="Branch type" labelHidden={p.compact} value={p.kind} options={BRANCH_KINDS} onChange={(v) => p.onKind(v as BranchKind)} />
        <Input
          label="Branch name"
          labelHidden={p.compact}
          value={p.name}
          placeholder="short-english-name"
          invalid={bad}
          onChange={p.onName}
        />
      </Grid>
      {badChars ? (
        <Text size="xs" tone="danger">
          Lowercase latin letters, digits, dot, dash or underscore.
        </Text>
      ) : null}
      {badWord ? (
        <Text size="xs" tone="danger">
          Name what the branch contains: bug, change and bugfix are not allowed as words.
        </Text>
      ) : null}
      {p.kind === 'hotfix' ? (
        <Text size="xs" tone="warning">
          {p.compact
            ? `Production fix: branches from ${HOTFIX_BASE}. Open Details to use another base.`
            : `Production fix: branch from ${HOTFIX_BASE} and open the PR against it.`}
        </Text>
      ) : null}
    </Stack>
  )
}

type HoursMode = 'start' | 'finish' | 'fill' | 'view'

/** The engineer's hours on a task, always shown: Original Estimate, Remaining and Completed (standard §4.5).
 *  start: the expected hours are entered (Remaining follows the estimate). finish/fill: Completed is entered,
 *  Remaining becomes 0, an estimate that was never set can still be given. view: read-only. */
function HoursFields({ d, mode }: { d: Detail; mode: HoursMode }) {
  const estLocked = mode === 'view' || (mode !== 'start' && !!d.estimate)
  const est = estLocked ? numStr(d.estimate) : read(estimateIn)
  const remLocked = mode !== 'start'
  const rem = mode === 'start' ? read(remainingIn) : mode === 'view' ? numStr(d.remaining) : '0'
  const compLocked = mode === 'start' || mode === 'view' || (mode === 'fill' && !!d.completed)
  const comp = compLocked ? numStr(d.completed) || (mode === 'start' ? '0' : '') : read(hours)
  const caption =
    mode === 'start'
      ? 'Original estimate: your own expected hours, not the agent run time. Remaining starts equal to it.'
      : mode === 'view'
        ? ''
        : 'Completed: your own net hours (prompting, steering, review, testing), split with tasks that ran at the same time. Remaining becomes 0.'
  return (
    <Stack gap="xs">
      <Grid columns={3} gap="sm">
        <Input
          label="Original estimate"
          value={est}
          placeholder="h"
          disabled={estLocked}
          invalid={!estLocked && hoursBad(est)}
          onChange={(v) => {
            if (read(remainingIn) === read(estimateIn)) set(remainingIn, v)
            set(estimateIn, v)
          }}
        />
        <Input label="Remaining" value={rem} placeholder="h" disabled={remLocked} invalid={!remLocked && hoursBad(rem)} onChange={(v) => set(remainingIn, v)} />
        <Input label="Completed" value={comp} placeholder="1.5" disabled={compLocked} invalid={!compLocked && hoursBad(comp)} onChange={(v) => set(hours, v)} />
      </Grid>
      {mode === 'start' && !est.trim() ? (
        <Text size="xs" tone="warning">
          No original estimate yet: enter your expected hours.
        </Text>
      ) : null}
      {caption ? (
        <Text size="xs" muted>
          {caption}
        </Text>
      ) : null}
    </Stack>
  )
}

/** Only what the engineer changed in Start: the estimate (and Remaining) go to ADO with --from-engineer. */
function estimatePatch(d: Detail): { estimate?: string; remaining?: string } {
  const e = read(estimateIn).trim()
  const r = read(remainingIn).trim()
  return {
    ...(e && e !== numStr(d.estimate) ? { estimate: e } : {}),
    ...(r && (r !== numStr(d.remaining) || (e && e !== numStr(d.estimate))) ? { remaining: r } : {}),
  }
}

function StartFields({ d, label }: { d: Detail; label: string }) {
  const opts = read(projects).map((p) => ({ value: p.id, label: p.name }))
  const kind = read(branchKind)
  const name = read(branchName)
  const valid = branchOk(name)
  const br = fullBranch(kind, name)
  return (
    <Stack gap="sm">
      <Select label="Repo" value={read(projectId)} placeholder="Choose the Orca project" options={opts} onChange={(v) => set(projectId, v)} />
      <BranchFields
        kind={kind}
        name={name}
        onKind={(v) => {
          set(branchKind, v)
          if (v === 'hotfix' && !read(base).trim()) set(base, HOTFIX_BASE)
          if (v !== 'hotfix' && read(base) === HOTFIX_BASE) set(base, '')
        }}
        onName={(v) => set(branchName, v)}
      />
      <Grid columns={2} gap="sm">
        <Select
          label="Agent"
          value={read(agent)}
          options={[
            { value: 'claude', label: 'Claude Code' },
            { value: 'codex', label: 'Codex' },
          ]}
          onChange={(v) => set(agent, v)}
        />
        <Input
          label="Base branch"
          value={read(base)}
          placeholder={kind === 'hotfix' ? HOTFIX_BASE : 'repo default'}
          invalid={kind === 'hotfix' && !read(base).trim()}
          onChange={(v) => set(base, v)}
        />
      </Grid>
      <Button
        tone="accent"
        icon="play"
        disabled={!!read(busy) || !read(projectId) || !valid || (kind === 'hotfix' && !read(base).trim()) || hoursBad(read(estimateIn)) || hoursBad(read(remainingIn))}
        onPress={() =>
          act('Starting', () =>
            plugin.request(
              'ado.start',
              { id: d.id, projectId: read(projectId), branch: br, agent: read(agent), base: read(base), ...(d.state === 'New' ? estimatePatch(d) : {}) },
              { timeoutMs: 120_000 }
            )
          )
        }
      >
        {label}
      </Button>
    </Stack>
  )
}

function StartBox({ d }: { d: Detail }) {
  return (
    <Box border radius="md" padding="md" gap="sm">
      <Text weight="semibold">Start</Text>
      <HoursFields d={d} mode="start" />
      <StartFields d={d} label="Activate and start agent" />
      <Row justify="center">
        <Button
          variant="ghost"
          size="sm"
          disabled={!!read(busy) || hoursBad(read(estimateIn)) || hoursBad(read(remainingIn))}
          onPress={() => act('Activating', () => plugin.request('ado.activate', { id: d.id, ...estimatePatch(d) }))}
        >
          Only set Active
        </Button>
      </Row>
    </Box>
  )
}

function ResolveBox({ d }: { d: Detail }) {
  const others = (read(cache)?.items ?? []).filter((i) => isWork(i) && i.state === 'Active' && i.id !== d.id).length
  const h = read(hours).trim().replace(',', '.')
  const e = d.estimate ? '' : read(estimateIn).trim()
  const bad = hoursBad(h) || hoursBad(e)
  const t = read(token).trim().replace(/[\s,]/g, '')
  const tokenBad = !!t && !/^\d+$/.test(t)
  return (
    <Box border radius="md" padding="md" gap="sm">
      <Text weight="semibold">Finish</Text>
      <HoursFields d={d} mode="finish" />
      {others ? (
        <Callout tone="warning" icon="warning">
          <Text size="sm">{`${others} other task${others === 1 ? ' is' : 's are'} Active too: split the overlapping hours, never count an hour twice.`}</Text>
        </Callout>
      ) : null}
      <Grid columns={2} gap="sm">
        <Input label="Build" value={read(build)} placeholder="3.48.2144" onChange={(v) => set(build, v)} />
        <Input label="Token" value={read(token)} placeholder="125000" invalid={tokenBad} onChange={(v) => set(token, v)} />
      </Grid>
      <Button
        tone="success"
        icon="check"
        disabled={!!read(busy) || !h || bad || tokenBad}
        onPress={() =>
          act('Resolving', () =>
            plugin.request('ado.resolve', { id: d.id, hours: read(hours), build: read(build), token: read(token), ...(e ? { estimate: e } : {}) })
          )
        }
      >
        Mark Resolved
      </Button>
      <Text size="xs" muted>
        Token rolls up to the story, feature and epic. You set Resolved; the PM decides Closed.
      </Text>
    </Box>
  )
}

/** §6.6: once every task is done, the engineer resolves the story by hand (all AC met). */
function StoryBox({ d }: { d: Detail }) {
  const open = d.openTasks ?? 0
  const tasks = d.taskCount ?? 0
  if (!tasks)
    return (
      <Callout tone="warning" icon="warning">
        <Text size="sm">This story has no tasks. Ask your agent to create them before work starts.</Text>
      </Callout>
    )
  if (open)
    return (
      <Text size="sm" muted>
        {`${open} of its children still open. Resolve the story after its tasks.`}
      </Text>
    )
  if (isTmp(d.title)) return null
  return (
    <Box border radius="md" padding="md" gap="sm">
      <Text weight="semibold">Resolve the story</Text>
      <Text size="sm">
        {`All ${tasks} task${tasks === 1 ? ' is' : 's are'} done. Resolve the story once every acceptance criterion is met.`}
      </Text>
      {d.title.startsWith('ui: ') ? (
        <Text size="xs" tone="warning">
          A ui story also needs the PM/PO review on the test environment first.
        </Text>
      ) : null}
      <Button
        tone="success"
        icon="check"
        disabled={!!read(busy)}
        onPress={() => act('Resolving', () => plugin.request('ado.resolveStory', { id: d.id }))}
      >
        Mark story Resolved
      </Button>
      <Text size="xs" muted>
        You set Resolved; the PM decides Closed.
      </Text>
    </Box>
  )
}

/** A merged PR resolves the task by itself, so the Finish fields are filled in afterwards. Only the missing ones show. */
function FillBox({ d }: { d: Detail }) {
  const m = missingOf(d)
  const h = m.hours ? read(hours).trim().replace(',', '.') : ''
  const e = m.estimate ? read(estimateIn).trim() : ''
  const bad = hoursBad(h) || hoursBad(e)
  const t = read(token).trim().replace(/[\s,]/g, '')
  const tokenBad = !!t && !/^\d+$/.test(t)
  const any = !!h || !!e || m.remaining || (m.build && !!read(build).trim()) || (m.token && !!t)
  return (
    <Box border radius="md" padding="md" gap="sm">
      <Text weight="semibold">Finish</Text>
      <Text size="sm" muted>
        Resolved by its PR, but the dashboard still misses these. You keep it Resolved; the PM decides Closed.
      </Text>
      <HoursFields d={d} mode="fill" />
      {m.build || m.token ? (
        <Grid columns={2} gap="sm">
          {m.build ? <Input label="Build" value={read(build)} placeholder="3.48.2144" onChange={(v) => set(build, v)} /> : null}
          {m.token ? <Input label="Token" value={read(token)} placeholder="125000" invalid={tokenBad} onChange={(v) => set(token, v)} /> : null}
        </Grid>
      ) : null}
      <Button
        tone="accent"
        icon="check"
        disabled={!!read(busy) || !any || bad || tokenBad}
        onPress={() =>
          act('Saving', () =>
            plugin.request('ado.fill', {
              id: d.id,
              ...(h ? { hours: h } : {}),
              ...(e ? { estimate: e } : {}),
              ...(m.remaining ? { remaining: '0' } : {}),
              ...(m.build && read(build).trim() ? { build: read(build) } : {}),
              ...(m.token && t ? { token: read(token) } : {}),
            })
          )
        }
      >
        Save
      </Button>
    </Box>
  )
}

function DetailView() {
  const d = read(detail)
  const err = read(detailError)
  const top = (
    <Row justify="between" align="center">
      <Button variant="ghost" size="sm" onPress={() => set(selected, null)}>
        Back
      </Button>
      {d ? <Link href={d.url}>Open in ADO</Link> : null}
    </Row>
  )
  if (err)
    return (
      <Stack gap="sm">
        {top}
        <Callout tone="danger" icon="warning">
          <Text size="sm">{err}</Text>
        </Callout>
      </Stack>
    )
  if (!d)
    return (
      <Stack gap="sm">
        {top}
        <Skeleton lines={8} label="Loading" />
      </Stack>
    )
  const facts = [
    d.activity ? { label: 'Activity', value: d.activity } : null,
    d.repo ? { label: 'Repo', value: d.repo } : null,
    d.area ? { label: 'Area', value: d.area } : null,
    d.iteration ? { label: 'Sprint', value: leaf(d.iteration) } : null,
    d.sp != null ? { label: 'SP', value: String(d.sp) } : null,
    d.token != null ? { label: 'Token', value: d.token.toLocaleString('en-US') } : null,
  ].filter(Boolean) as { label: string; value: string }[]
  const work = isWork(d)
  return (
    <Stack gap="md">
      {top}
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={stateTone(d.state)}>{d.state}</Badge>
          {pLabel(d) ? <Badge tone={prioTone(prio(d))}>{pLabel(d)}</Badge> : null}
          <Text size="xs" muted>{`${d.type} #${d.id} · ${d.project}`}</Text>
        </Row>
        <Heading level={3}>{d.title}</Heading>
        {d.parent ? (
          <Text size="xs" muted>{`Story #${d.parent.id} · ${d.parent.title}`}</Text>
        ) : null}
      </Stack>
      {read(busy) ? <Spinner label={read(busy) ?? ''} /> : null}
      <Notice />
      {work && d.state === 'New' ? <StartBox d={d} /> : null}
      {work && d.state === 'Active' ? <ResolveBox d={d} /> : null}
      {isStory(d) && (d.state === 'New' || d.state === 'Active' || d.state === 'Waiting') ? <StoryBox d={d} /> : null}
      {work && d.state === 'Active' ? (
        <Collapsible title="Start agent again" open={read(agentOpen)} onChange={(o) => set(agentOpen, o)}>
          <StartFields d={d} label="Start agent" />
        </Collapsible>
      ) : null}
      {work && (d.state === 'Resolved' || d.state === 'Closed') ? (
        Object.values(missingOf(d)).some(Boolean) ? <FillBox d={d} /> : <HoursFields d={d} mode="view" />
      ) : null}
      {d.state === 'Resolved' ? (
        <Callout tone="success" icon="check">
          <Text size="sm">Resolved. The PM decides when it is Closed.</Text>
        </Callout>
      ) : null}
      {facts.length ? (
        <Collapsible title="Details" description="Activity, repo, sprint">
          <KeyValue items={facts} />
        </Collapsible>
      ) : null}
      {d.desc ? (
        <Collapsible title="Description">
          <Text size="sm">{d.desc}</Text>
        </Collapsible>
      ) : null}
      {d.ac ? (
        <Collapsible title="Acceptance criteria">
          <Text size="sm">{d.ac}</Text>
        </Collapsible>
      ) : null}
      {d.repro ? (
        <Collapsible title="Repro steps">
          <Text size="sm">{d.repro}</Text>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  return read(selected) == null ? <ItemList /> : <DetailView />
}

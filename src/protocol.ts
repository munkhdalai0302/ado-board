// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/** One row of `ado my --json`. */
export type Item = {
  id: number
  type: string
  state: string
  title: string
  project: string
  sp: number | null
  remaining: number | null
  /** Tasks/Bugs: Original Estimate and Completed Work (the engineer's own hours). */
  estimate?: number | null
  completed?: number | null
  /** The item's own priority (Task/Bug keep the default 6). */
  priority?: number | null
  /** The parent story's priority: what orders Tasks and Bugs. */
  parentPriority?: number | null
  /** The parent story's title (groups New tasks by story in the 'stories' layout). */
  parentTitle?: string | null
  /** The feature above (a task's story's parent, or a story's parent). Standard §1.12: the highest-priority feature goes first. */
  featurePriority?: number | null
  featureTitle?: string | null
  /** Open stories: children not yet Resolved/Closed (Removed ignored). */
  openTasks?: number
  /** A story whose tasks are all done: the engineer resolves it by hand (§6.6). Never set for a 'tmp - ' story. */
  readyToResolve?: boolean
  /** e.g. internom\бууз */
  iteration?: string | null
  /** The project's current sprint path. */
  currentIteration?: string | null
  /** From the sprint's dates: an Active item in a 'past' sprint was left behind. */
  iterationState?: 'past' | 'current' | 'future' | null
  tags: string[]
  repo: string | null
  changed: string | null
  url: string
  parentId: number | null
}

/** `ado wi <id> --json`. */
export type Detail = Item & {
  area?: string
  activity?: string | null
  estimate?: number | null
  completed?: number | null
  /** Custom.Token: AI tokens spent (task) or the sum of the children (story/feature/epic). */
  token?: number | null
  build?: string | null
  desc?: string
  ac?: string
  repro?: string
  parent?: { id: number; type: string; title: string; state: string; sp: number | null }
  /** Stories: live Task children, and children not yet done. */
  taskCount?: number
}

/** What the worker keeps in storage under CACHE_KEY; the panel reads it as a persisted atom. */
export type Cache = { items: Item[]; at: number; error: string | null }
export const CACHE_KEY = 'cache'

/** One finding of `ado check --json`: a personal dashboard block (wiki "Personal dashboard", standard §7). */
export type Check = {
  block: string
  /** The block's name on the ADO dashboard (Mongolian). */
  wiki: string
  label: string
  fix: string
  id: number
  /** 'day' for the over-10h block (title = the date). */
  type: string
  title: string
  project: string | null
  detail: string
}
export type Checks = { items: Check[]; at: number; error: string | null }
export const CHECKS_KEY = 'checks'

/** `ado today`: my Completed Work on tasks/bugs resolved today and the SP of my stories Resolved today. */
export type Today = { day: string; hours: number; sp: number; tasks: number[]; stories: number[]; at: number; error: string | null }
export const TODAY_KEY = 'today'
/** yyyy-mm-dd of this machine's local day, the day `ado today` counts. */
export const localDay = (d = new Date()): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** Wiki version control: a branch name describes the content; these are banned as whole words. Same rule as ado pr-create. */
export const BRANCH_BAD = /(^|[-._])(bug|change|bugfix|засвар|өөрчлөлт|алдаа)([-._]|$)/

/** ok=false carries the ado CLI's `refused: ...` or `error: ...` line. */
export type Result = { ok: boolean; message: string }

export type ProjectOption = { id: string; name: string }

declare module 'orca' {
  interface PluginRequests {
    /** Re-reads my work items into the cache. */
    'ado.refresh': { output: Result }
    'ado.item': { input: { id: number }; output: { item?: Detail; error?: string } }
    /** Orca projects, and the one whose remote is <adoProject>/_git/<repo>. */
    'ado.projects': {
      input: { adoProject: string; repo: string | null }
      output: { matched: string | null; projects: ProjectOption[] }
    }
    /** estimate/remaining: the engineer's own expected hours (Original Estimate; Remaining starts equal to it). */
    'ado.activate': { input: { id: number; estimate?: string; remaining?: string }; output: Result }
    /** Resolves a story by hand once its tasks are done (ado refuses while one is open). */
    'ado.resolveStory': { input: { id: number }; output: Result }
    /** Moves the item to its project's current sprint (ado set <id> iter=current). */
    'ado.toCurrentSprint': { input: { id: number }; output: Result }
    /** hours = the engineer's confirmed hours; token = all agents' real tokens for the task (rolls up to story/feature/epic). */
    'ado.resolve': { input: { id: number; hours: string; build?: string; token?: string; estimate?: string }; output: Result }
    /** Fills what a task resolved by its PR merge still misses (hours, build, Token); the state is left alone. */
    'ado.fill': {
      input: { id: number; hours?: string; build?: string; token?: string; estimate?: string; remaining?: string }
      output: Result
    }
    /** Sets the task Active, creates the worktree on `branch` and starts the agent on it. */
    'ado.start': {
      input: { id: number; projectId: string; branch: string; agent: string; base?: string; estimate?: string; remaining?: string }
      output: Result & { workspaceId?: string }
    }
  }
}

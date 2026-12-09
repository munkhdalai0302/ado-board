// `orca plugin check` renders the panel once per scenario with the worker on a fresh host.
// The worker's refresh would call the real ado CLI, so scenarios seed a fresh cache.
import { defineCheck } from 'orca/testing'
import { localDay } from './protocol'

const now = Date.now()
const item = (id: number, state: string, title: string, type = 'Task') => ({
  id, type, state, title, project: 'internom', sp: type === 'User Story' ? 2 : null, remaining: type === 'User Story' ? null : 3,
  priority: type === 'User Story' ? 7 : 6, parentPriority: id % 3 === 0 ? 2 : 7, iteration: id === 61261 ? 'internom\\цас' : 'internom\\бууз', currentIteration: 'internom\\бууз', iterationState: (id === 61261 ? 'past' : 'current') as 'past' | 'current', tags: ['repo:frontend'], repo: 'frontend', changed: null, url: `https://dev.azure.com/chinggis-systems/internom/_workitems/edit/${id}`, parentId: 1,
})

export default defineCheck({
  board: {
    storage: {
      cache: {
        items: [
          item(61261, 'Active', 'бараа - ангилал - жагсаах - номын ангилал ба барааны ангилал тусдаа цэс'),
          item(59431, 'Active', 'бараа - ангилал - дэлгэрэнгүй - api холбох'),
          item(60915, 'New', 'бараа - сэтгэгдэл - admin - нэмэх & засах & устгах - profile нэгтгэхэд сэтгэгдэл шилжүүлэх'),
          item(61177, 'New', 'тасгийн banner зургийг сольж эсвэл хасаж хадгалахад хуучин зураг s3 дээр устахгүй үлддэг', 'Bug'),
          item(61233, 'Active', 'db: бараа - ангилал - жагсаах', 'User Story'),
          item(60676, 'Resolved', 'бараа - ангилал - тасаг - жагсаах & эрэмбэлэх - эрэмбэлэх'),
        ],
        at: now,
        error: null,
      },
      today: { day: localDay(), hours: 3.5, sp: 2, tasks: [60676], stories: [], at: now, error: null },
    },
  },
  empty: { storage: { cache: { items: [], at: now, error: null } } },
  noPat: { storage: { cache: { items: [], at: now, error: 'error: no PAT: set ORCA_AZURE_DEVOPS_TOKEN' } } },
})

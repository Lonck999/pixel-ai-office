import { join } from 'node:path'
import type { EventBus } from '../agents/eventBus.ts'
import type { AgentRunManager } from '../agents/agentRunManager.ts'
import type { RuntimeStore } from '../agents/runtimeStore.ts'
import type { FlowEngine } from '../flow/flowEngine.ts'
import { DocumentStore } from './documentStore.ts'
import { PlatformSettingsStore } from './platformSettings.ts'
import type { defaultPlatformSettings } from './platformSettings.ts'
import { RecordsService } from './records.ts'
import { ResearchIndex } from './researchIndex.ts'
import { SkillLibrary } from './skillLibrary.ts'
import { UsageLedger } from './usageLedger.ts'

/**
 * 把 #69 的各個部分接起來（index.ts 與測試共用）：
 * 1. createLibrary：技能庫、研究索引、文件、平台設定（要在流程引擎之前建立，傳給 FlowEngine）
 * 2. attachLibrary：用量（聽 EventBus）、工作紀錄（讀流程引擎與 agent 執行層）——在流程引擎之後
 */

export interface LibraryCore {
  skills: SkillLibrary
  research: ResearchIndex
  documents: DocumentStore
  settings: PlatformSettingsStore
  init(): Promise<void>
  flush(): Promise<void>
}

export function createLibrary(o: {
  dataDir: string
  bus: EventBus
  workspaceDirOf: (companyId: string) => string
  mountTarget?: string
  initialSettings?: Parameters<typeof defaultPlatformSettings>[0]
  now?: () => Date
  onWarn?: (message: string) => void
}): LibraryCore {
  const onWarn = o.onWarn ?? (() => {})
  const skills = new SkillLibrary({
    rootDir: join(o.dataDir, 'skills'),
    ...(o.mountTarget ? { mountTarget: o.mountTarget } : {}),
    ...(o.now ? { now: o.now } : {}),
    onWarn,
    onChange: (ch) =>
      o.bus.publish({
        type: 'skill.updated',
        skillId: ch.skillId,
        version: ch.version,
        status: ch.status,
        at: ch.at,
      }),
  })
  const research = new ResearchIndex({
    dataDir: o.dataDir,
    ...(o.now ? { now: o.now } : {}),
    onWarn,
  })
  const documents = new DocumentStore({
    dataDir: o.dataDir,
    workspaceDirOf: o.workspaceDirOf,
    ...(o.now ? { now: o.now } : {}),
    onWarn,
  })
  const settings = new PlatformSettingsStore({
    dataDir: o.dataDir,
    ...(o.initialSettings ? { initial: o.initialSettings } : {}),
    onWarn,
  })
  return {
    skills,
    research,
    documents,
    settings,
    async init() {
      await settings.init()
      await skills.init()
      await research.init()
      await documents.init()
    },
    async flush() {
      await skills.flush()
      await research.flush()
      await documents.flush()
      await settings.flush()
    },
  }
}

export interface LibraryAttached {
  usage: UsageLedger
  records: RecordsService
  unsubscribe: () => void
}

export function attachLibrary(
  core: LibraryCore,
  o: {
    dataDir: string
    bus: EventBus
    engine: FlowEngine
    manager: AgentRunManager
    runtime: RuntimeStore
    companyName?: (companyId: string) => string | null
    timeZone?: string
    now?: () => Date
    onWarn?: (message: string) => void
  },
): LibraryAttached {
  const usage = new UsageLedger({
    dataDir: o.dataDir,
    attemptOf: (runId) => o.manager.peekRun(runId)?.attempt ?? 0,
    caseOf: (runId) => o.engine.caseOfRun(runId),
    ...(o.companyName ? { companyName: o.companyName } : {}),
    settings: () => core.settings.get(),
    ...(o.timeZone ? { timeZone: o.timeZone } : {}),
    ...(o.onWarn ? { onWarn: o.onWarn } : {}),
  })
  const unsubscribe = o.bus.subscribe((m) => usage.onEvent(m.event))
  const records = new RecordsService({
    dataDir: o.dataDir,
    cases: () => o.engine.allCases(),
    runs: () => o.manager.listRuns(),
    readEvents: (run) => o.runtime.readEvents(run),
    retentionDays: () => core.settings.get().logRetentionDays,
    ...(o.now ? { now: o.now } : {}),
    ...(o.onWarn ? { onWarn: o.onWarn } : {}),
  })
  return { usage, records, unsubscribe }
}

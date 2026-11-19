import { mkdir, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  ID_PATTERN,
  SKILL_STATUS_NAMES,
  skillDetailsSchema,
  skillRecordSchema,
  summarizeSkill,
} from '@pixel-ai-office/shared'
import type {
  FormatDetails,
  SkillApproval,
  SkillRecord,
  SkillStatus,
  SkillSummary,
  SkillVersion,
} from '@pixel-ai-office/shared'
import { WriteQueue, readJsonFile, writeAtomic } from './fsUtil.ts'

/**
 * 大樓共用技能庫（#69）：技能不屬於任何一家公司（docs「技能庫所有公司共用」）。
 *
 * 資料夾（平台資料目錄下 skills/）：
 * - library/<技能 id>/skill.json：技能與所有版本（草稿、審查、驗證、點頭紀錄）
 * - library/<技能 id>/versions/<版本>/SKILL.md：每一版的內容
 * - published/<技能 id>/SKILL.md、meta.json、published/INDEX.md：**只有已放進技能庫的版本**；
 *   這個資料夾以唯讀方式掛進每家公司容器的 /opt/skills（草稿、沒通過的版本容器看不到）
 *
 * 狀態只能照流程走：草稿 → 審查中 → 驗證中 →（外來的）等你點頭 → 已放進技能庫；任何一關不過 → 沒通過。
 * 狀態由流程引擎依審查部門、驗證部門的交付與使用者的決定推進；這個類別只負責存放與檢查順序。
 */

export type SkillDetails = FormatDetails<'skill'>

export class SkillLibraryError extends Error {
  override name = 'SkillLibraryError'
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface SkillChange {
  skillId: string
  version: string
  status: SkillStatus
  at: string
}

export interface SkillLibraryOptions {
  /** 平台資料目錄下的 skills/ */
  rootDir: string
  /** 容器裡的掛載位置（只用在說明文字與 INDEX.md） */
  mountTarget?: string
  now?: () => Date
  onWarn?: (message: string) => void
  onChange?: (change: SkillChange) => void
}

/** 每個狀態可以接著到哪些狀態 */
const NEXT: Record<SkillStatus, readonly SkillStatus[]> = {
  draft: ['reviewing', 'rejected'],
  reviewing: ['verifying', 'rejected'],
  verifying: ['awaiting_approval', 'published', 'rejected'],
  awaiting_approval: ['published', 'rejected'],
  published: ['superseded'],
  rejected: [],
  superseded: [],
}

const VERSION_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/

function safeVersion(v: string): string {
  const cleaned = v
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
  return (cleaned || '1').slice(0, 50)
}

function mdEscapeLine(s: string): string {
  return s.replace(/\r?\n/g, ' ').trim()
}

/** 依技能部門交付的 details 產生 SKILL.md（開頭是給 agent 找技能用的 front matter） */
export function renderSkillMd(d: SkillDetails, version: string, approvals: SkillApproval[] = []) {
  const name = d.name ?? d.skillId
  const lines = [
    '---',
    `name: ${d.skillId}`,
    `title: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(mdEscapeLine(d.whenToUse))}`,
    `version: ${version}`,
    `updated: ${d.updatedAt}`,
    `origin: ${d.origin}`,
    `source: ${d.sourceUrl ?? 'null'}`,
    `license: ${d.license ? JSON.stringify(d.license) : 'null'}`,
    '---',
    '',
    `# ${mdEscapeLine(name)}`,
    '',
    '## 什麼時候用',
    '',
    d.whenToUse,
    '',
    '## 步驟',
    '',
    ...d.steps.map((s, i) => `${i + 1}. ${mdEscapeLine(s)}`),
    '',
    '## 注意事項',
    '',
    ...(d.cautions.length > 0 ? d.cautions.map((c) => `- ${mdEscapeLine(c)}`) : ['- （沒有）']),
    '',
    '## 來源與授權',
    '',
    `- 來源：${d.origin === 'external' ? `外來（${d.sourceUrl ?? '沒寫網址'}）` : '技能部門自己寫的'}`,
    `- 授權：${d.license ?? (d.origin === 'external' ? '授權不明' : '平台內部使用')}`,
    `- 版本：${version}（更新日期 ${d.updatedAt}）`,
  ]
  if (approvals.length > 0) {
    lines.push('', '## 審查與驗證紀錄', '')
    for (const a of approvals) {
      const stage = { review: '審查', verification: '驗證', user: '使用者' }[a.stage]
      lines.push(
        `- ${a.at.slice(0, 10)} ${stage}：${a.decision === 'pass' ? '通過' : '不通過'}${a.comment ? `（${mdEscapeLine(a.comment)}）` : ''}`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}

export class SkillLibrary {
  readonly rootDir: string
  readonly libraryDir: string
  /** 以唯讀方式掛進容器的資料夾（只有已放進技能庫的版本） */
  readonly publishedDir: string
  readonly mountTarget: string
  private readonly now: () => Date
  private readonly onWarn: (message: string) => void
  private readonly onChange: (change: SkillChange) => void
  private readonly skills = new Map<string, SkillRecord>()
  private readonly writes: WriteQueue

  constructor(o: SkillLibraryOptions) {
    this.rootDir = resolve(o.rootDir)
    this.libraryDir = join(this.rootDir, 'library')
    this.publishedDir = join(this.rootDir, 'published')
    this.mountTarget = o.mountTarget ?? '/opt/skills'
    this.now = o.now ?? (() => new Date())
    this.onWarn = o.onWarn ?? (() => {})
    this.onChange = o.onChange ?? (() => {})
    this.writes = new WriteQueue((err) => this.onWarn(`寫入技能庫失敗：${String(err)}`))
  }

  /** 讀進所有技能，並照紀錄重建 published/（確保容器看到的只有已放進技能庫的版本） */
  async init(): Promise<void> {
    await mkdir(this.libraryDir, { recursive: true })
    await mkdir(this.publishedDir, { recursive: true })
    let dirs: string[]
    try {
      dirs = await readdir(this.libraryDir)
    } catch {
      dirs = []
    }
    for (const id of dirs) {
      if (!ID_PATTERN.test(id)) continue
      const raw = await readJsonFile(join(this.libraryDir, id, 'skill.json'), this.onWarn)
      if (raw === null) continue
      const parsed = skillRecordSchema.safeParse(raw)
      if (!parsed.success) {
        this.onWarn(`技能「${id}」的 skill.json 格式不對，略過`)
        continue
      }
      this.skills.set(parsed.data.id, parsed.data)
    }
    await this.writes.push(() => this.rebuildPublished())
  }

  async flush(): Promise<void> {
    await this.writes.flush()
  }

  list(): SkillRecord[] {
    return [...this.skills.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  summaries(): SkillSummary[] {
    return this.list().map((s) => summarizeSkill(s, this.mountTarget))
  }

  get(id: string): SkillRecord | undefined {
    return this.skills.get(id)
  }

  require(id: string): SkillRecord {
    const s = this.skills.get(id)
    if (!s) throw new SkillLibraryError('SKILL_NOT_FOUND', `找不到技能「${id}」`)
    return s
  }

  version(id: string, version: string): SkillVersion {
    const v = this.require(id).versions.find((x) => x.version === version)
    if (!v) throw new SkillLibraryError('SKILL_NOT_FOUND', `技能「${id}」沒有版本「${version}」`)
    return v
  }

  /** 已放進技能庫的技能（容器 /opt/skills 看得到的） */
  published(): Array<{ skill: SkillRecord; version: SkillVersion }> {
    return this.list().flatMap((s) => {
      const v = s.publishedVersion
        ? s.versions.find((x) => x.version === s.publishedVersion)
        : undefined
      return v ? [{ skill: s, version: v }] : []
    })
  }

  /** 技能部門交出新技能（或新版本）：存成草稿 */
  createDraft(input: { details: unknown; createdBy: SkillVersion['createdBy'] }): {
    skill: SkillRecord
    version: SkillVersion
  } {
    const parsed = skillDetailsSchema.safeParse(input.details)
    if (!parsed.success) {
      throw new SkillLibraryError(
        'SKILL_INVALID',
        `技能內容格式不對：${parsed.error.issues.map((i) => i.message).join('；')}`,
      )
    }
    const d = parsed.data
    const time = this.now().toISOString()
    const existing = this.skills.get(d.skillId)
    let version = safeVersion(d.version)
    if (existing) {
      const used = new Set(existing.versions.map((v) => v.version))
      if (used.has(version)) {
        let n = 2
        while (used.has(`${version}-r${n}`)) n++
        version = `${version}-r${n}`
      }
    }
    if (!VERSION_SAFE.test(version)) version = `v${existing ? existing.versions.length + 1 : 1}`
    const details = { ...d, version } as SkillDetails
    const v: SkillVersion = {
      version,
      status: 'draft',
      contentMd: renderSkillMd(details, version),
      details: details as unknown as Record<string, unknown>,
      createdAt: time,
      createdBy: input.createdBy,
      approvals: [],
      rejectedReason: null,
      publishedAt: null,
      gateId: null,
    }
    const skill: SkillRecord = existing ?? {
      schemaVersion: 1,
      id: d.skillId,
      name: d.name ?? d.skillId,
      origin: d.origin,
      sourceUrl: d.sourceUrl,
      license: d.license,
      whenToUse: d.whenToUse,
      status: 'draft',
      publishedVersion: null,
      latestVersion: version,
      versions: [],
      createdAt: time,
      updatedAt: time,
    }
    skill.versions.push(v)
    skill.latestVersion = version
    skill.status = 'draft'
    // 新版本的說明蓋過舊的（已放進技能庫的那一版不動，直到新版通過）
    skill.name = d.name ?? skill.name
    skill.origin = d.origin
    skill.sourceUrl = d.sourceUrl
    skill.license = d.license
    skill.whenToUse = d.whenToUse
    skill.updatedAt = time
    this.skills.set(skill.id, skill)
    this.save(skill, v)
    return { skill, version: v }
  }

  /** 推進到下一個狀態（照 NEXT 的順序；跳關會丟錯） */
  advance(
    id: string,
    version: string,
    status: SkillStatus,
    extra: { approval?: SkillApproval; rejectedReason?: string; gateId?: string | null } = {},
  ): SkillVersion {
    const skill = this.require(id)
    const v = this.version(id, version)
    if (!NEXT[v.status].includes(status)) {
      throw new SkillLibraryError(
        'SKILL_BAD_STATE',
        `技能「${id}」v${version} 現在是「${SKILL_STATUS_NAMES[v.status]}」，不能直接變成「${SKILL_STATUS_NAMES[status]}」`,
      )
    }
    if (status === 'published') {
      const passed = (stage: SkillApproval['stage']) =>
        [...v.approvals, ...(extra.approval ? [extra.approval] : [])].some(
          (a) => a.stage === stage && a.decision === 'pass',
        )
      if (!passed('review') || !passed('verification')) {
        throw new SkillLibraryError('SKILL_BAD_STATE', '技能要通過審查與驗證才能放進技能庫')
      }
      if (skill.origin === 'external' && !passed('user')) {
        throw new SkillLibraryError('SKILL_BAD_STATE', '外來技能要使用者點頭才能放進技能庫')
      }
    }
    const time = this.now().toISOString()
    if (extra.approval) v.approvals.push(extra.approval)
    if (extra.rejectedReason !== undefined) v.rejectedReason = extra.rejectedReason
    if (extra.gateId !== undefined) v.gateId = extra.gateId
    v.status = status
    if (status === 'published') {
      v.publishedAt = time
      v.contentMd = renderSkillMd(v.details as unknown as SkillDetails, v.version, v.approvals)
      const prev = skill.publishedVersion
        ? skill.versions.find((x) => x.version === skill.publishedVersion)
        : undefined
      if (prev && prev.version !== v.version) prev.status = 'superseded'
      skill.publishedVersion = v.version
    }
    if (skill.latestVersion === v.version) skill.status = status
    skill.updatedAt = time
    this.save(skill, v, status === 'published')
    this.onChange({ skillId: id, version, status, at: time })
    return v
  }

  /** 記下等使用者點頭的確認關卡 */
  setGate(id: string, version: string, gateId: string | null): void {
    const skill = this.require(id)
    this.version(id, version).gateId = gateId
    skill.updatedAt = this.now().toISOString()
    this.save(skill)
  }

  private save(skill: SkillRecord, v?: SkillVersion, republish = false): void {
    const snapshot = structuredClone(skill)
    const vsnap = v ? structuredClone(v) : undefined
    void this.writes.push(async () => {
      const dir = join(this.libraryDir, snapshot.id)
      if (vsnap) {
        await writeAtomic(join(dir, 'versions', vsnap.version, 'SKILL.md'), vsnap.contentMd)
      }
      await writeAtomic(join(dir, 'skill.json'), `${JSON.stringify(snapshot, null, 2)}\n`)
      if (republish) await this.rebuildPublished()
    })
  }

  /** 照目前的紀錄重寫 published/：每個已放進技能庫的技能一個資料夾＋INDEX.md；其他的刪掉 */
  private async rebuildPublished(): Promise<void> {
    await mkdir(this.publishedDir, { recursive: true })
    const pub = this.published()
    const keep = new Set(pub.map((p) => p.skill.id))
    for (const name of await readdir(this.publishedDir)) {
      if (name === 'INDEX.md') continue
      // 只刪平台自己建的技能資料夾（名稱一定符合 id 規則）
      if (!keep.has(name) && ID_PATTERN.test(name)) {
        await rm(join(this.publishedDir, name), { recursive: true, force: true })
      }
    }
    for (const { skill, version } of pub) {
      await writeAtomic(join(this.publishedDir, skill.id, 'SKILL.md'), version.contentMd)
      await writeAtomic(
        join(this.publishedDir, skill.id, 'meta.json'),
        `${JSON.stringify(
          {
            id: skill.id,
            name: skill.name,
            version: version.version,
            origin: skill.origin,
            sourceUrl: skill.sourceUrl,
            license: skill.license,
            publishedAt: version.publishedAt,
            createdBy: {
              companyId: version.createdBy.companyId,
              departmentId: version.createdBy.departmentId,
            },
          },
          null,
          2,
        )}\n`,
      )
    }
    const index = [
      '# 共用技能庫（唯讀）',
      '',
      `所有公司共用的做事方法。每個技能一個資料夾：${this.mountTarget}/<技能 id>/SKILL.md。這裡只能讀，要新增或修改技能請發技能需求單給技能部門（requests kind=skill）。`,
      '',
      ...(pub.length === 0
        ? ['（目前沒有技能）']
        : pub.map(
            ({ skill, version }) =>
              `- \`${skill.id}\` ${skill.name}（v${version.version}，${skill.origin === 'external' ? '外來' : '自己寫的'}）：${mdEscapeLine(skill.whenToUse)}`,
          )),
      '',
    ].join('\n')
    await writeAtomic(join(this.publishedDir, 'INDEX.md'), index)
  }
}

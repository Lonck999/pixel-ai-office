import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type {
  ApiErrorResponse,
  CaseStatus,
  ExportBlockedDetails,
  ExportListResponse,
  ExportManifest,
  ExportResponse,
} from '@pixel-ai-office/shared'
import { EXPORT_ID_PATTERN, exportManifestSchema } from '@pixel-ai-office/shared'
import { buildApp } from '../app.ts'
import { ServiceError } from '../companies/serviceError.ts'
import type { CommandRunner } from '../docker/commandRunner.ts'
import { CaseExportService, bundleMainCommit, exportIdOf } from '../exports/caseExport.ts'
import type { ExportCaseInfo } from '../exports/caseExport.ts'
import { pathRule } from '../exports/secretScan.ts'
import { dockerGitRunner, hostGitRunner } from '../flow/workspaceGit.ts'
import { createHarness, script, settle } from './flowHarness.ts'
import type { Harness } from './flowHarness.ts'

/**
 * 成品匯出（看板 #93）：用主機上真的 git 在暫存倉庫跑（不需要 Docker）。
 * 測試用的「機密」都是用字串接出來的假值，檔案裡沒有任何長得像真 token 的字面值。
 */

const FAKE_CLAUDE_TOKEN = `${['sk', 'ant', 'oat01'].join('-')}-${'A1b2'.repeat(8)}`
const FAKE_TELEGRAM_TOKEN = `${'1234567890'}:${'AAF'}${'x'.repeat(32)}`
const FAKE_KEY_HEADER = `${'-----BEGIN '}${'RSA PRIVATE'}${' KEY-----'}`
const FAKE_ASSIGNMENT = `${'DEPLOY_'}${'SECRET'}=${'q9'.repeat(12)}`
const FAKE_VALUES = [FAKE_CLAUDE_TOKEN, FAKE_TELEGRAM_TOKEN, FAKE_KEY_HEADER, 'q9'.repeat(12)]

const ID = ['-c', 'user.name=測試', '-c', 'user.email=t@example.invalid']

let root: string
let dataDir: string
let ws: string
let cases: Map<string, ExportCaseInfo>
let clock: number
let svc: CaseExportService
let logs: Array<{ level: string; message: string; data?: object }>

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function commitFile(dir: string, path: string, content: string, message: string) {
  await mkdir(join(dir, path, '..'), { recursive: true })
  await writeFile(join(dir, path), content)
  // 不要換行警告（Windows 的 autocrlf）
  sh(dir, '-c', 'core.autocrlf=false', 'add', '-f', '--', path)
  sh(dir, ...ID, 'commit', '-q', '-m', message)
}

function setCase(status: CaseStatus, id = 'case-1', companyId = 'acme'): void {
  cases.set(id, { id, companyId, title: '里程換算小工具', status })
}

function getCase(id: string): ExportCaseInfo {
  const c = cases.get(id)
  if (!c) throw new ServiceError(404, 'CASE_NOT_FOUND', `找不到案件「${id}」`)
  return c
}

function makeService(over: Partial<ConstructorParameters<typeof CaseExportService>[0]> = {}) {
  return new CaseExportService({
    dataDir,
    run: hostGitRunner(() => ws),
    hostWorkspaceDir: () => ws,
    getCase,
    // 每次匯出往後一秒，匯出 id 才看得出先後
    now: () => new Date((clock += 1000)),
    log: (level, message, data) => logs.push({ level, message, ...(data ? { data } : {}) }),
    ...over,
  })
}

/** 讀 zip 的中央目錄，回裡面的檔名（不含資料夾） */
function zipEntries(buf: Buffer): string[] {
  let eocd = buf.length - 22
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--
  if (eocd < 0) throw new Error('不是 zip 檔')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const names: string[] = []
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 中央目錄壞了')
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    if (!name.endsWith('/')) names.push(name)
    p += 46 + nameLen + extraLen + commentLen
  }
  return names.sort()
}

function exportDirOf(m: ExportManifest): string {
  return join(dataDir, 'companies', m.companyId, 'exports', m.caseId, m.id)
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
}

/** 一個像真的公司工作區：main 上有檔案與一次合併、.gitignore、node_modules、.worktrees 裡有還沒合併的工作分支 */
async function seedWorkspace(): Promise<void> {
  await mkdir(ws, { recursive: true })
  sh(ws, 'init', '-q', '-b', 'main')
  sh(ws, ...ID, 'commit', '-q', '--allow-empty', '-m', '初始化公司工作區')
  await commitFile(ws, '.gitignore', 'node_modules/\ndist/\n', '設定：.gitignore')
  // 已合併的工作分支
  sh(ws, 'switch', '-q', '-c', 'work/wi-1')
  await commitFile(ws, 'src/convert.js', 'export const km = (m) => m * 1.609\n', '功能：換算函式')
  await commitFile(ws, 'docs/使用說明.md', '# 使用說明\n', '文件：使用說明')
  sh(ws, 'switch', '-q', 'main')
  sh(ws, ...ID, 'merge', '-q', '--no-ff', '-m', '合併 work/wi-1', 'work/wi-1')
  // 沒進版控的東西：不能出現在 zip
  await mkdir(join(ws, 'node_modules', 'left-pad'), { recursive: true })
  await writeFile(join(ws, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n')
  await writeFile(join(ws, 'scratch.txt'), '還沒 commit 的草稿\n')
  // 還沒合併的工作分支，放在 .worktrees/ 的 worktree 裡
  await mkdir(join(ws, '.git', 'info'), { recursive: true })
  await writeFile(join(ws, '.git', 'info', 'exclude'), '/.worktrees/\n')
  sh(ws, 'worktree', 'add', '-q', '-b', 'work/wi-2', '.worktrees/wi-2', 'main')
  await commitFile(join(ws, '.worktrees', 'wi-2'), 'src/report.js', 'export const r = 1\n', '報表')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pao-export-'))
  dataDir = join(root, 'data')
  ws = join(dataDir, 'companies', 'acme', 'workspace')
  cases = new Map()
  clock = Date.parse('2026-11-20T01:00:00.000Z')
  logs = []
  svc = makeService()
})

afterEach(async () => {
  await svc.idle()
  await rm(root, { recursive: true, force: true })
})

// 一次匯出要跑二十幾個 git 指令；Windows 上全部測試一起跑時比較慢
describe('成品匯出（真的 git）', { timeout: 120_000 }, () => {
  it('匯出 main：zip 的檔案＝git ls-tree main、bundle clone 出來是同一個 commit 與歷史；manifest 內容正確', async () => {
    await seedWorkspace()
    setCase('closed')
    const head = sh(ws, 'rev-parse', 'main')
    const m = await svc.create('case-1')

    expect(exportManifestSchema.safeParse(m).success).toBe(true)
    expect(m.id).toMatch(EXPORT_ID_PATTERN)
    expect(m).toMatchObject({
      schemaVersion: 1,
      companyId: 'acme',
      caseId: 'case-1',
      caseTitle: '里程換算小工具',
      caseStatus: 'closed',
      branch: 'main',
      commit: head,
      trigger: 'manual',
      partial: false,
      // 沒合併的分支照樣列出來（結案時被放棄的工作項目）
      unmergedBranches: ['work/wi-2'],
      fileCount: 3,
      commitCount: Number(sh(ws, 'rev-list', '--count', 'main')),
      secretScan: { clean: true },
    })
    expect(m.createdAt).toBe('2026-11-20T01:00:01.000Z')
    expect(m.id).toBe(exportIdOf(new Date(m.createdAt)))

    const dir = exportDirOf(m)
    expect(dir).toBe(join(dataDir, 'companies', 'acme', 'exports', 'case-1', m.id))
    expect((await readdir(dir)).sort()).toEqual(['manifest.json', 'repo.bundle', 'source.zip'])
    // 存檔的 manifest 跟回傳的一樣
    expect(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))).toEqual(m)

    // zip：跟 main 的檔案清單一樣；沒有 .worktrees、node_modules、沒 commit 的檔案
    const zip = await readFile(join(dir, 'source.zip'))
    const tracked = sh(ws, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', 'main')
      .split('\n')
      .sort()
    expect(tracked).toEqual(['.gitignore', 'docs/使用說明.md', 'src/convert.js'])
    expect(zipEntries(zip)).toEqual(tracked)
    expect(m.artifacts.zip).toEqual({
      file: 'source.zip',
      downloadName: `acme-case-1-${head.slice(0, 7)}.zip`,
      size: zip.length,
      sha256: await sha256(join(dir, 'source.zip')),
    })

    // bundle：檔頭的 main 是同一個 commit；clone 出來的歷史跟工作區的 main 一樣，沒有沒合併的分支
    const bundle = join(dir, 'repo.bundle')
    expect(await bundleMainCommit(bundle)).toBe(head)
    expect(m.artifacts.bundle).toMatchObject({
      file: 'repo.bundle',
      downloadName: `acme-case-1-${head.slice(0, 7)}.bundle`,
      sha256: await sha256(bundle),
    })
    const clone = join(root, 'clone')
    sh(root, 'clone', '-q', '-b', 'main', bundle, clone)
    expect(sh(clone, 'rev-parse', 'HEAD')).toBe(head)
    expect(sh(clone, 'log', '--format=%H %s')).toBe(sh(ws, 'log', '--format=%H %s', 'main'))
    expect(sh(clone, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/main')).toBe(
      'refs/remotes/origin/main',
    )
    expect(sh(clone, 'for-each-ref', '--format=%(refname)')).not.toContain('work/')
    expect(existsSync(join(clone, 'src', 'report.js'))).toBe(false)

    // 工作區沒被動到：暫存資料夾清掉了、工作樹狀態一樣
    expect(await readdir(join(ws, '.git', 'pao-export'))).toEqual([])
    expect(sh(ws, 'status', '--porcelain')).toBe('?? scratch.txt')
    expect(sh(ws, 'rev-parse', 'main')).toBe(head)
  })

  it('等你點頭結案也算完成的成果；其他狀態照樣能匯出，但標 partial 並列出沒合併的工作分支', async () => {
    await seedWorkspace()
    setCase('waiting_close_approval')
    const done = await svc.create('case-1')
    expect(done.partial).toBe(false)

    for (const status of ['active', 'waiting_architecture_approval', 'cancelled'] as const) {
      setCase(status)
      const m = await svc.create('case-1')
      expect(m.caseStatus).toBe(status)
      expect(m.partial).toBe(true)
      expect(m.unmergedBranches).toEqual(['work/wi-2'])
    }
    const list = await svc.list('case-1')
    expect(list.partialNow).toBe(true)
    expect(list.exports.map((x) => x.partial)).toEqual([true, true, true, false])

    // 合併之後就不在清單裡
    sh(ws, ...ID, 'merge', '-q', '--no-ff', '-m', '合併 work/wi-2', 'work/wi-2')
    const merged = await svc.create('case-1')
    expect(merged.unmergedBranches).toEqual([])
    expect(merged.fileCount).toBe(4)
  })

  it('機密掃描：main 的內容有像 token 的字串就不匯出，只回路徑與規則名稱，不回內容', async () => {
    await seedWorkspace()
    setCase('closed')
    await commitFile(ws, 'src/config.js', `const t = '${FAKE_CLAUDE_TOKEN}'\n`, '設定')
    await commitFile(ws, 'deploy/bot.txt', `bot ${FAKE_TELEGRAM_TOKEN}\n`, '機器人')
    await commitFile(ws, 'deploy/server.txt', `${FAKE_KEY_HEADER}\nMIIabc\n`, '金鑰')
    await commitFile(ws, 'deploy/run.sh', `export ${FAKE_ASSIGNMENT}\n`, '部署指令')
    await commitFile(ws, 'api/.env', 'PORT=3000\n', '不該進版控的 .env')
    await commitFile(ws, 'api/.env.example', 'PORT=\nAPI_TOKEN=\n', '範例檔沒關係')
    await commitFile(
      ws,
      'api/env.js',
      'const API_TOKEN = process.env.SOME_LONG_VARIABLE_NAME\n',
      '讀環境變數沒關係',
    )

    const err = await svc.create('case-1').then(
      () => null,
      (e: unknown) => e as ServiceError,
    )
    expect(err).toBeInstanceOf(ServiceError)
    expect(err).toMatchObject({ statusCode: 409, code: 'EXPORT_BLOCKED_SECRETS' })
    const details = err!.details as ExportBlockedDetails
    expect(details.truncated).toBe(false)
    expect(details.findings).toEqual([
      { path: 'src/config.js', rule: 'claude-token', where: 'tree', commit: null },
      { path: 'deploy/bot.txt', rule: 'telegram-bot-token', where: 'tree', commit: null },
      { path: 'deploy/server.txt', rule: 'private-key', where: 'tree', commit: null },
      { path: 'deploy/run.sh', rule: 'secret-assignment', where: 'tree', commit: null },
      { path: 'api/.env', rule: 'env-file', where: 'tree', commit: null },
    ])
    // 回應、失敗紀錄、平台紀錄都沒有比對到的內容
    const failureFile = join(dataDir, 'companies', 'acme', 'exports', 'case-1', 'last-failure.json')
    const everything =
      JSON.stringify({ message: err!.message, details }) +
      (await readFile(failureFile, 'utf8')) +
      JSON.stringify(logs)
    for (const v of FAKE_VALUES) expect(everything).not.toContain(v)
    // 沒有產生任何匯出、暫存檔也沒有留下
    const list = await svc.list('case-1')
    expect(list.exports).toEqual([])
    expect(list.lastFailure).toMatchObject({
      code: 'EXPORT_BLOCKED_SECRETS',
      trigger: 'manual',
      findings: details.findings,
    })
    expect(await readdir(join(dataDir, 'companies', 'acme', 'exports', 'case-1'))).toEqual([
      'last-failure.json',
    ])
    expect(existsSync(join(ws, '.git', 'pao-export'))).toBe(false)
  })

  it('機密掃描：現在的 main 是乾淨的、但歷史裡出現過（bundle 會帶出去）也擋；清乾淨後可以匯出並清掉失敗紀錄', async () => {
    await mkdir(ws, { recursive: true })
    sh(ws, 'init', '-q', '-b', 'main')
    await commitFile(ws, 'README.md', '# 專案\n', '初始')
    setCase('closed')
    const clean = sh(ws, 'rev-parse', 'main')
    await commitFile(ws, 'notes/setup.md', `token: ${FAKE_CLAUDE_TOKEN}\n`, '筆記')
    await commitFile(ws, 'old/.env.production', 'A=1\n', '設定檔')
    const leaked = sh(ws, 'rev-parse', 'HEAD~1').slice(0, 12)
    sh(ws, 'rm', '-q', '-r', 'notes', 'old')
    sh(ws, ...ID, 'commit', '-q', '-m', '拿掉')
    const removed = sh(ws, 'rev-parse', 'HEAD').slice(0, 12)

    const err = await svc.create('case-1').then(
      () => null,
      (e: unknown) => e as ServiceError,
    )
    expect(err).toMatchObject({ statusCode: 409, code: 'EXPORT_BLOCKED_SECRETS' })
    const findings = (err!.details as ExportBlockedDetails).findings
    expect(findings).toHaveLength(2)
    expect(findings[0]).toMatchObject({
      path: 'notes/setup.md',
      rule: 'claude-token',
      where: 'history',
    })
    // 加進來與拿掉的 commit 都符合，回其中一個
    expect([leaked, removed]).toContain(findings[0]!.commit)
    expect(findings[1]).toEqual({
      path: 'old/.env.production',
      rule: 'env-file',
      where: 'history',
      commit: null,
    })
    expect(JSON.stringify(err!.details) + err!.message).not.toContain(FAKE_CLAUDE_TOKEN)
    expect((await svc.list('case-1')).lastFailure?.code).toBe('EXPORT_BLOCKED_SECRETS')

    // 把歷史清掉（回到乾淨的 commit）就能匯出
    sh(ws, 'reset', '-q', '--hard', clean)
    const m = await svc.create('case-1')
    expect(m.commit).toBe(clean)
    expect((await svc.list('case-1')).lastFailure).toBeNull()
  })

  it('檔名規則：.env 與憑證檔算機密，範例檔與一般檔案不算', () => {
    expect(pathRule('.env')).toBe('env-file')
    expect(pathRule('api/.env.local')).toBe('env-file')
    expect(pathRule('api/.ENV')).toBe('env-file')
    expect(pathRule('.env.example')).toBeNull()
    expect(pathRule('a/.env.sample')).toBeNull()
    expect(pathRule('a/.env.template')).toBeNull()
    expect(pathRule('home/.claude/.credentials.json')).toBe('credential-file')
    expect(pathRule('keys/id_ed25519')).toBe('credential-file')
    expect(pathRule('certs/server.key')).toBe('credential-file')
    expect(pathRule('src/env.ts')).toBeNull()
    expect(pathRule('docs/key.md')).toBeNull()
    expect(pathRule('src/.key')).toBeNull()
  })

  it('每個案件只留最新 5 份，舊的與沒寫完的資料夾刪掉；別的案件不受影響', async () => {
    await seedWorkspace()
    setCase('closed')
    setCase('closed', 'case-2')
    const other = await svc.create('case-2')
    // 沒寫完的匯出（沒有 manifest）
    const broken = join(dataDir, 'companies', 'acme', 'exports', 'case-1', '20200101T000000000Z')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'source.zip'), 'x')
    const made: ExportManifest[] = []
    for (let i = 0; i < 7; i++) made.push(await svc.create('case-1'))

    const list = await svc.list('case-1')
    expect(list.keepLatest).toBe(5)
    expect(list.exports.map((m) => m.id)).toEqual(
      made
        .slice(2)
        .map((m) => m.id)
        .reverse(),
    )
    const dirs = await readdir(join(dataDir, 'companies', 'acme', 'exports', 'case-1'))
    expect(dirs.sort()).toEqual(
      made
        .slice(2)
        .map((m) => m.id)
        .sort(),
    )
    expect(existsSync(exportDirOf(made[0]!))).toBe(false)
    expect((await svc.list('case-2')).exports.map((m) => m.id)).toEqual([other.id])
  })

  it('本機模式：工作區還不是 git 倉庫就先初始化（main＋空的初始提交）再匯出；容器模式回 409 EXPORT_NO_REPO', async () => {
    setCase('active')
    const strict = makeService()
    await expect(strict.create('case-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'EXPORT_NO_REPO',
    })
    // 沒有倉庫時不可以往上找到別的倉庫，也不可以自己建
    expect(existsSync(ws)).toBe(false)

    const local = makeService({ initRepoIfMissing: true })
    const m = await local.create('case-1')
    expect(sh(ws, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(m).toMatchObject({ commit: sh(ws, 'rev-parse', 'main'), fileCount: 0, commitCount: 1 })
    expect(m.partial).toBe(true)
    expect(zipEntries(await readFile(join(exportDirOf(m), 'source.zip')))).toEqual([])
    expect(await bundleMainCommit(join(exportDirOf(m), 'repo.bundle'))).toBe(m.commit)
  })

  it('沒有 main 分支回 409 EXPORT_NO_MAIN', async () => {
    await mkdir(ws, { recursive: true })
    sh(ws, 'init', '-q', '-b', 'work/wi-1')
    await commitFile(ws, 'a.js', 'a\n', 'a')
    setCase('active')
    await expect(svc.create('case-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'EXPORT_NO_MAIN',
    })
  })

  it('容器模式：git 都經過 docker exec --workdir /workspace <容器> git，檔案寫到工作區的 .git/pao-export/ 再搬到主機的 exports/', async () => {
    await seedWorkspace()
    setCase('closed')
    const calls: string[][] = []
    const host = hostGitRunner(() => ws)
    // 假的 docker：檢查參數後，在主機的工作區跑同一個 git 指令（工作區是綁定掛載，兩邊是同一個資料夾）
    const fakeDocker: CommandRunner = async (command, args) => {
      calls.push([command, ...args])
      expect(command).toBe('docker')
      expect(args.slice(0, 5)).toEqual([
        'exec',
        '--workdir',
        '/workspace',
        'pao-company-acme',
        'git',
      ])
      return host('acme', args.slice(5), null)
    }
    const docker = makeService({
      run: dockerGitRunner({
        dockerBin: 'docker',
        run: fakeDocker,
        containerName: (id) => `pao-company-${id}`,
        containerWorkspace: '/workspace',
      }),
    })
    const m = await docker.create('case-1')
    expect(m.commit).toBe(sh(ws, 'rev-parse', 'main'))
    const flat = calls.map((c) => c.slice(6).join(' '))
    expect(flat.every((c) => c.startsWith('-c safe.directory=*'))).toBe(true)
    expect(flat).toContain(
      `-c safe.directory=* archive --format=zip -o .git/pao-export/${m.id}/source.zip ${m.commit}`,
    )
    expect(flat).toContain(
      `-c safe.directory=* bundle create .git/pao-export/${m.id}/repo.bundle main`,
    )
    // 機密掃描在打包之前
    const firstGrep = flat.findIndex((c) => c.includes(' grep '))
    expect(firstGrep).toBeGreaterThan(-1)
    expect(firstGrep).toBeLessThan(flat.findIndex((c) => c.includes(' archive ')))
    expect(zipEntries(await readFile(join(exportDirOf(m), 'source.zip')))).toHaveLength(3)
  })
})

describe('成品匯出 API', { timeout: 120_000 }, () => {
  let app: FastifyInstance

  beforeEach(async () => {
    app = buildApp({
      // 匯出的 API 用不到公司服務
      service: {} as never,
      version: '0.0.0-test',
      dockerEnabled: false,
      exports: { exports: svc },
    })
    await seedWorkspace()
    setCase('closed')
  })

  afterEach(async () => {
    await app.close()
  })

  it('POST 匯出 → GET 清單 → 下載 zip 與 bundle（檔名安全、內容與 sha256 相符）', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/export' })
    expect(res.statusCode).toBe(201)
    const m = res.json<ExportResponse>().export
    const head = sh(ws, 'rev-parse', 'main')
    expect(m.commit).toBe(head)

    const list = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/exports' })
    ).json<ExportListResponse>()
    expect(list).toMatchObject({
      caseId: 'case-1',
      companyId: 'acme',
      caseStatus: 'closed',
      partialNow: false,
      keepLatest: 5,
      lastFailure: null,
    })
    expect(list.exports).toEqual([m])

    for (const kind of ['zip', 'bundle'] as const) {
      const dl = await app.inject({
        method: 'GET',
        url: `/api/cases/case-1/exports/${m.id}/download?kind=${kind}`,
      })
      expect(dl.statusCode).toBe(200)
      expect(dl.headers['content-disposition']).toBe(
        `attachment; filename="acme-case-1-${head.slice(0, 7)}.${kind}"`,
      )
      expect(dl.headers['content-type']).toBe(
        kind === 'zip' ? 'application/zip' : 'application/octet-stream',
      )
      expect(dl.headers['x-content-type-options']).toBe('nosniff')
      expect(Number(dl.headers['content-length'])).toBe(m.artifacts[kind].size)
      expect(dl.rawPayload.length).toBe(m.artifacts[kind].size)
      expect(createHash('sha256').update(dl.rawPayload).digest('hex')).toBe(
        m.artifacts[kind].sha256,
      )
    }
    const zip = await app.inject({
      method: 'GET',
      url: `/api/cases/case-1/exports/${m.id}/download?kind=zip`,
    })
    expect(zipEntries(zip.rawPayload)).toEqual(['.gitignore', 'docs/使用說明.md', 'src/convert.js'])
  })

  it('下載會檢查案件 id、匯出 id、kind；路徑跳不出匯出資料夾', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/cases/case-1/export' })
    ).json<ExportResponse>().export
    // 放一個「如果路徑跳得出去就會被讀到」的檔案
    await writeFile(join(dataDir, 'companies', 'acme', 'company.json'), '{"secret":true}')
    const get = async (url: string) => {
      const r = await app.inject({ method: 'GET', url })
      return { status: r.statusCode, code: r.json<ApiErrorResponse>().error?.code, body: r.body }
    }
    const base = `/api/cases/case-1/exports`
    const bad: Array<[string, number, string]> = [
      [`${base}/${m.id}/download`, 400, 'INVALID_KIND'],
      [`${base}/${m.id}/download?kind=exe`, 400, 'INVALID_KIND'],
      [`${base}/${m.id}/download?kind=..%2Fmanifest.json`, 400, 'INVALID_KIND'],
      [`${base}/..%2F..%2Fcompany.json/download?kind=zip`, 400, 'INVALID_EXPORT_ID'],
      [`${base}/..%5C..%5Ccompany.json/download?kind=zip`, 400, 'INVALID_EXPORT_ID'],
      [`${base}/${m.id}%00/download?kind=zip`, 400, 'INVALID_EXPORT_ID'],
      [`${base}/${m.id.toLowerCase()}/download?kind=zip`, 400, 'INVALID_EXPORT_ID'],
      [`${base}/20200101T000000000Z/download?kind=zip`, 404, 'EXPORT_NOT_FOUND'],
      [`/api/cases/case-9/exports/${m.id}/download?kind=zip`, 404, 'CASE_NOT_FOUND'],
      [`/api/cases/..%2F..%2Facme/exports/${m.id}/download?kind=zip`, 400, 'INVALID_CASE_ID'],
      [`/api/cases/Case_1/exports/${m.id}/download?kind=zip`, 400, 'INVALID_CASE_ID'],
    ]
    for (const [url, status, code] of bad) {
      const r = await get(url)
      expect([url, r.status, r.code]).toEqual([url, status, code])
      expect(r.body).not.toContain('secret')
    }
    // 檔案被刪掉：404，不是 500
    await rm(join(exportDirOf(m), 'repo.bundle'))
    expect(await get(`${base}/${m.id}/download?kind=bundle`)).toMatchObject({
      status: 404,
      code: 'EXPORT_FILE_MISSING',
    })
    // manifest 被改過（檔名指到別的地方）也只會送固定檔名的檔案
    const manifestFile = join(exportDirOf(m), 'manifest.json')
    const tampered = JSON.parse(await readFile(manifestFile, 'utf8')) as ExportManifest
    tampered.artifacts.zip.file = '../../../company.json'
    tampered.artifacts.zip.downloadName = 'evil".exe'
    await writeFile(manifestFile, JSON.stringify(tampered))
    const dl = await app.inject({ method: 'GET', url: `${base}/${m.id}/download?kind=zip` })
    expect(dl.statusCode).toBe(200)
    expect(dl.headers['content-disposition']).toBe(
      `attachment; filename="acme-case-1-${m.commit.slice(0, 7)}.zip"`,
    )
    expect(zipEntries(dl.rawPayload)).toHaveLength(3)
  })

  it('錯誤：找不到案件 404、案件 id 格式不對 400、被機密掃描擋下 409（只有路徑與規則）、沒有倉庫 409', async () => {
    const post = async (url: string) => {
      const r = await app.inject({ method: 'POST', url })
      return { status: r.statusCode, error: r.json<ApiErrorResponse>().error, body: r.body }
    }
    expect(await post('/api/cases/case-9/export')).toMatchObject({
      status: 404,
      error: { code: 'CASE_NOT_FOUND' },
    })
    expect(await post('/api/cases/BAD%20ID/export')).toMatchObject({
      status: 400,
      error: { code: 'INVALID_CASE_ID' },
    })
    const listMissing = await app.inject({ method: 'GET', url: '/api/cases/case-9/exports' })
    expect(listMissing.statusCode).toBe(404)

    await commitFile(ws, 'src/config.js', `const t = '${FAKE_CLAUDE_TOKEN}'\n`, '設定')
    const blocked = await post('/api/cases/case-1/export')
    expect(blocked.status).toBe(409)
    expect(blocked.error.code).toBe('EXPORT_BLOCKED_SECRETS')
    expect(blocked.error.details).toEqual({
      findings: [{ path: 'src/config.js', rule: 'claude-token', where: 'tree', commit: null }],
      truncated: false,
    })
    expect(blocked.body).not.toContain(FAKE_CLAUDE_TOKEN)
    const list = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/exports' })
    ).json<ExportListResponse>()
    expect(list.exports).toEqual([])
    expect(list.lastFailure?.findings).toHaveLength(1)

    setCase('active', 'case-3', 'empty-co')
    const noRepo = makeService({ hostWorkspaceDir: () => join(root, 'nowhere') })
    const app2 = buildApp({
      service: {} as never,
      version: '0.0.0-test',
      dockerEnabled: true,
      exports: { exports: noRepo },
    })
    const r = await app2.inject({ method: 'POST', url: '/api/cases/case-3/export' })
    expect(r.statusCode).toBe(409)
    expect(r.json<ApiErrorResponse>().error.code).toBe('EXPORT_NO_REPO')
    await app2.close()
  })
})

describe('結案自動匯出（假 agent 跑完整個案件）', { timeout: 120_000 }, () => {
  let h: Harness
  let detach: () => void

  beforeEach(async () => {
    h = await createHarness()
    await h.companies.add('acme')
    await seedWorkspace()
    svc = makeService({ getCase: (id) => h.engine.getCase(id) })
    detach = svc.attach(h.bus)
  })

  afterEach(async () => {
    detach()
    await svc.idle()
    await h.close()
  })

  async function runToCloseGate(): Promise<string> {
    let c = await h.engine.createCase('acme', {
      title: '里程換算',
      idea: '做一個里程換算小工具',
      fake: script(),
    })
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_plan_approval')
    await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_close_approval')
    return c.id
  }

  it('案件還沒結案不會自動匯出；你點頭結案後自動做一份（trigger=auto-close、不是 partial）', async () => {
    const id = await runToCloseGate()
    await svc.idle()
    expect((await svc.list(id)).exports).toEqual([])

    await h.engine.approveClose(id)
    await settle(h, id)
    await svc.idle()
    const list = await svc.list(id)
    expect(list.caseStatus).toBe('closed')
    expect(list.exports).toHaveLength(1)
    const m = list.exports[0]!
    expect(m).toMatchObject({
      trigger: 'auto-close',
      caseStatus: 'closed',
      partial: false,
      commit: sh(ws, 'rev-parse', 'main'),
      caseTitle: '里程換算',
    })
    expect(existsSync(join(exportDirOf(m), 'source.zip'))).toBe(true)
    expect(existsSync(join(exportDirOf(m), 'repo.bundle'))).toBe(true)

    // 結案後案件再更新：main 沒變就不重做；main 前進（文件 commit 進來）再做一份
    h.bus.publish({ type: 'case.updated', case: { ...summary(h, id) } })
    await svc.idle()
    expect((await svc.list(id)).exports).toHaveLength(1)
    await commitFile(ws, 'docs/交付文件.md', '# 交付\n', '文件：交付文件')
    h.bus.publish({ type: 'case.updated', case: { ...summary(h, id) } })
    await svc.idle()
    const after = await svc.list(id)
    expect(after.exports).toHaveLength(2)
    expect(after.exports[0]).toMatchObject({
      trigger: 'auto-close',
      commit: sh(ws, 'rev-parse', 'main'),
      fileCount: 4,
    })
  })

  it('自動匯出被機密掃描擋下：不產生檔案、留下失敗紀錄給畫面顯示，同一個 commit 不會一直重掃', async () => {
    const id = await runToCloseGate()
    await commitFile(ws, 'deploy/run.sh', `export ${FAKE_ASSIGNMENT}\n`, '部署指令')
    await h.engine.approveClose(id)
    await settle(h, id)
    await svc.idle()
    const list = await svc.list(id)
    expect(list.exports).toEqual([])
    expect(list.lastFailure).toMatchObject({
      trigger: 'auto-close',
      code: 'EXPORT_BLOCKED_SECRETS',
      findings: [{ path: 'deploy/run.sh', rule: 'secret-assignment', where: 'tree', commit: null }],
    })
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('結案自動匯出沒做成'))).toBe(
      true,
    )
    expect(JSON.stringify(logs)).not.toContain('q9'.repeat(12))

    const at = list.lastFailure!.at
    h.bus.publish({ type: 'case.updated', case: { ...summary(h, id) } })
    await svc.idle()
    expect((await svc.list(id)).lastFailure!.at).toBe(at)
  })
})

function summary(h: Harness, caseId: string) {
  const e = h.events.findLast((x) => x.type === 'case.updated' && x.case.id === caseId)
  if (!e || e.type !== 'case.updated') throw new Error('沒有 case.updated 事件')
  return e.case
}

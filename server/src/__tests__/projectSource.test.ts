import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { flowCaseSchema, parseRepoInput, prBranchName } from '@pixel-ai-office/shared'
import type {
  ApiErrorResponse,
  CasePullRequest,
  CaseStatus,
  CompanyResponse,
  DetectEnvironmentResponse,
  FlowCase,
  GithubStatusResponse,
  PrPreviewResponse,
  PushPrResponse,
  RunnerJob,
} from '@pixel-ai-office/shared'
import {
  DockerExecLauncher,
  GIT_CREDENTIAL_ENV_NAMES,
  SECRET_ENV_NAMES,
  buildChildEnv,
  runEnv,
} from '../agents/runnerLauncher.ts'
import { buildApp } from '../app.ts'
import { CompanyService } from '../companies/companyService.ts'
import { CompanyStore } from '../companies/companyStore.ts'
import { ServiceError } from '../companies/serviceError.ts'
import { loadGithubSettings } from '../config.ts'
import type { GithubSettings } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import type { CommandRunner } from '../docker/commandRunner.ts'
import { DockerManager } from '../docker/dockerManager.ts'
import { scanRangeForSecrets } from '../exports/secretScan.ts'
import { dockerGitRunner, hostGitRunner } from '../flow/workspaceGit.ts'
import {
  ProjectSourceService,
  buildPrBody,
  hostExecRunner,
  platformDocDirOf,
  platformDocsToExclude,
  redactSecrets,
  workspaceCredentialProblems,
} from '../github/projectSource.ts'
import type { HostRunner } from '../github/projectSource.ts'
import { FakeDocker } from './fakeDocker.ts'
import { writeFakeGh } from './fakeGh.ts'
import type { FakeGhState } from './fakeGh.ts'
import { TEMPLATE_DIR } from './flowHarness.ts'

/**
 * 接手現有專案（看板 #100）：匯入與推回。
 * 「遠端」是本機的 bare 倉庫（file://），gh 是假的腳本——不會連到 GitHub、不會開真的 PR。
 * 測試用的「機密」都是用字串接出來的假值，檔案裡沒有任何長得像真 token 的字面值。
 */

vi.setConfig({ testTimeout: 60_000 })

const FAKE_TOKEN = `${['sk', 'ant', 'oat01'].join('-')}-${'Z9y8'.repeat(8)}`
const FAKE_ASSIGNMENT = `${'DEPLOY_'}${'SECRET'}=${'k7'.repeat(12)}`
const ID = ['-c', 'user.name=測試', '-c', 'user.email=t@example.invalid']
const OWNER = 'local-owner'
const REPO = `${OWNER}/sample`

let root: string
let dataDir: string
let remotes: string
let bare: string
let gh: { bin: string; stateFile: string }
let store: CompanyStore
let service: CompanyService
let source: ProjectSourceService
let app: FastifyInstance
let cases: Map<string, FlowCase>
let hostCalls: Array<{ command: string; args: string[] }>
let caseNotes: Array<{ caseId: string; type: string; message: string }>
let clock: number

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function commitFile(dir: string, path: string, content: string, message: string) {
  await mkdir(join(dir, path, '..'), { recursive: true })
  await writeFile(join(dir, path), content)
  sh(dir, '-c', 'core.autocrlf=false', 'add', '-f', '--', path)
  sh(dir, ...ID, 'commit', '-q', '-m', message)
}

/** 做一個「別人的專案」放到本機的 bare 倉庫：有程式、有測試、歷史裡有長得像 token 的測試資料 */
async function makeRemote(): Promise<void> {
  const seed = join(root, 'seed')
  await mkdir(seed, { recursive: true })
  sh(seed, 'init', '-q', '-b', 'main')
  sh(seed, 'config', 'core.autocrlf', 'false')
  await commitFile(
    seed,
    'package.json',
    `${JSON.stringify({ name: 'sample', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2)}\n`,
    '初始化',
  )
  await commitFile(seed, 'src/sum.js', 'export const sum = (a, b) => a + b\n', '加總')
  // 既有的歷史裡本來就有長得像 token 的測試資料（別人的專案常見）：不能因此擋下推回
  await commitFile(seed, 'test/fixtures/sample.env.txt', `${FAKE_ASSIGNMENT}\n`, '測試資料')
  await commitFile(seed, 'test/sum.test.js', "import test from 'node:test'\n", '測試')
  sh(seed, 'branch', 'develop')
  await mkdir(join(bare, '..'), { recursive: true })
  sh(root, 'init', '-q', '--bare', '-b', 'main', bare)
  sh(seed, 'push', '-q', bare, 'main', 'develop')
}

function settings(over: Partial<GithubSettings> = {}): GithubSettings {
  return {
    allowedOwners: [OWNER],
    // 本機的 bare 倉庫資料夾（這台 Windows 的 git 不吃 file:///C:/…，直接給路徑）
    remoteBase: `${remotes.split('\\').join('/')}/`,
    ghBin: gh.bin,
    maxFiles: 20_000,
    maxSizeMb: 500,
    ...over,
  }
}

const recordingHost: HostRunner = (command, args, options) => {
  hostCalls.push({ command, args: [...args] })
  return hostExecRunner(command, args, options)
}

async function build(over: Partial<GithubSettings> = {}): Promise<void> {
  await app?.close()
  source = new ProjectSourceService({
    settings: settings(over),
    dataDir,
    host: recordingHost,
    workspaceGit: hostGitRunner((id) => store.workspaceDir(id)),
    hostWorkspaceDir: (id) => store.workspaceDir(id),
    hostGitMode: true,
    companies: store,
    getCase: (id) => {
      const c = cases.get(id)
      if (!c) throw new ServiceError(404, 'CASE_NOT_FOUND', `找不到案件「${id}」`)
      return c
    },
    recordPullRequest: async (id, pr: CasePullRequest) => {
      cases.get(id)!.pullRequest = pr
    },
    noteCase: async (caseId, type, message) => {
      caseNotes.push({ caseId, type, message })
    },
    now: () => new Date((clock += 1000)),
  })
  const docker = new DockerManager(
    {
      enabled: false,
      bin: 'docker',
      image: 'x',
      namePrefix: 'pao',
      credentialsFile: null,
      containerHome: '/home/node',
      containerWorkspace: '/workspace',
    },
    new FakeDocker().runner,
  )
  service = new CompanyService({
    store,
    docker,
    template: await loadCompanyConfigDir(TEMPLATE_DIR),
    templateDir: TEMPLATE_DIR,
    projectSource: source,
    now: () => new Date((clock += 1000)),
  })
  app = buildApp({
    service,
    version: '0.0.0-test',
    dockerEnabled: false,
    github: { source },
  })
}

function addCase(id: string, status: CaseStatus, title = 'Speed up report 加快報表'): FlowCase {
  const t = new Date(clock).toISOString()
  const c = flowCaseSchema.parse({
    schemaVersion: 1,
    id,
    companyId: 'acme',
    title,
    idea: '把報表變快',
    status,
    flowId: 'dispatch-to-done',
    needsUi: false,
    chosenOptionId: null,
    approvedPlanHandoffId: null,
    mode: 'fake',
    fake: null,
    steps: [],
    workItems: [],
    handoffs: [],
    questions: [],
    gates: [],
    timeline: [],
    rejectCounts: {},
    dispatchCounts: {},
    nextSeq: 1,
    createdAt: t,
    updatedAt: t,
    closedAt: null,
  })
  cases.set(id, c)
  return c
}

async function importCompany(branch?: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/companies',
    payload: {
      name: '接手的專案',
      id: 'acme',
      source: { repo: REPO, ...(branch ? { branch } : {}) },
    },
  })
  expect(res.statusCode, res.body).toBe(201)
  return store.workspaceDir('acme')
}

function ghState(): FakeGhState {
  return existsSync(gh.stateFile)
    ? (JSON.parse(readFileSync(gh.stateFile, 'utf8')) as FakeGhState)
    : {}
}

async function setGhState(patch: FakeGhState): Promise<void> {
  await writeFile(gh.stateFile, JSON.stringify({ ...ghState(), ...patch }))
}

const remoteHead = (ref: string): string => sh(bare, 'rev-parse', '--verify', ref)
const remoteHas = (ref: string): boolean => {
  try {
    remoteHead(ref)
    return true
  } catch {
    return false
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pao-source-'))
  dataDir = join(root, 'data')
  remotes = join(root, 'remotes')
  bare = join(remotes, OWNER, 'sample.git')
  clock = Date.parse('2026-11-21T02:00:00.000Z')
  cases = new Map()
  hostCalls = []
  caseNotes = []
  store = new CompanyStore(dataDir)
  gh = await writeFakeGh(root)
  await makeRemote()
  await build()
})

afterEach(async () => {
  await app.close()
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe('來源的寫法與允許清單', () => {
  it('owner/name 與 https://github.com/… 都收；帶憑證的網址、別的主機、奇怪的寫法都不收，而且錯誤訊息不含原本的字串', () => {
    expect(parseRepoInput('my-org/my.project')).toMatchObject({
      ok: true,
      slug: 'my-org/my.project',
    })
    expect(parseRepoInput(' https://github.com/My-Org/proj.git ')).toMatchObject({
      ok: true,
      owner: 'My-Org',
      name: 'proj',
    })
    const secretUrl = `https://someone:${'gh'}${'p_'}${'a1B2'.repeat(9)}@github.com/my-org/proj`
    for (const bad of [
      secretUrl,
      'https://gitlab.com/a/b',
      'git@github.com:a/b.git',
      'a/b/c',
      '../x',
      'a/..',
      '',
    ]) {
      const r = parseRepoInput(bad)
      expect(r.ok, bad).toBe(false)
      if (!r.ok && bad !== '') expect(r.error).not.toContain(bad)
    }
    expect(redactSecrets(`fatal: unable to access '${secretUrl}/'`)).not.toContain('a1B2')
    expect(redactSecrets(`fatal: unable to access '${secretUrl}/'`)).toContain(
      'https://***@github.com',
    )
  })

  it('PAO_GITHUB_ALLOWED_OWNERS 是空的（預設）：整個功能關掉——狀態說明、匯入 403、什麼都沒建立', async () => {
    expect(loadGithubSettings({})).toMatchObject({
      allowedOwners: [],
      remoteBase: 'https://github.com/',
      ghBin: 'gh',
    })
    await build({ allowedOwners: [] })
    const st = (
      await app.inject({ method: 'GET', url: '/api/github/status' })
    ).json() as GithubStatusResponse
    expect(st.enabled).toBe(false)
    expect(st.reason).toContain('PAO_GITHUB_ALLOWED_OWNERS')
    const res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: 'x', id: 'acme', source: { repo: REPO } },
    })
    expect(res.statusCode).toBe(403)
    expect((res.json() as ApiErrorResponse).error.code).toBe('GITHUB_DISABLED')
    expect(await store.get('acme')).toBeNull()
    expect(existsSync(store.companyDir('acme'))).toBe(false)
    // 沒有碰到任何遠端
    expect(hostCalls).toEqual([])
  })

  it('允許清單有開，但這個 owner 不在裡面：403，不碰遠端；設定值的格式也會檢查', async () => {
    await build({ allowedOwners: ['someone-else'] })
    const res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: 'x', id: 'acme', source: { repo: REPO } },
    })
    expect(res.statusCode).toBe(403)
    expect((res.json() as ApiErrorResponse).error.code).toBe('GITHUB_OWNER_NOT_ALLOWED')
    expect(hostCalls).toEqual([])
    expect(
      loadGithubSettings({ PAO_GITHUB_ALLOWED_OWNERS: ' My-Org, other ' }).allowedOwners,
    ).toEqual(['my-org', 'other'])
    expect(() => loadGithubSettings({ PAO_GITHUB_ALLOWED_OWNERS: 'a/b' })).toThrow(
      /PAO_GITHUB_ALLOWED_OWNERS/,
    )
    const withCred = `https://u:${'p'.repeat(12)}@example.invalid/`
    expect(() => loadGithubSettings({ PAO_GITHUB_REMOTE_BASE: withCred })).toThrow(/不能帶帳號/)
    try {
      loadGithubSettings({ PAO_GITHUB_REMOTE_BASE: withCred })
    } catch (err) {
      expect(String(err)).not.toContain('p'.repeat(12))
    }
  })
})

describe('匯入', () => {
  it('開公司時匯入：工作區的 main 是來源分支的 commit、歷史完整、沒有 remote、沒有憑證、沒有多的檔案；公司記下來源並寫時間軸', async () => {
    const st = (
      await app.inject({ method: 'GET', url: '/api/github/status' })
    ).json() as GithubStatusResponse
    expect(st).toMatchObject({ enabled: true, allowedOwners: [OWNER], reason: null })
    const ws = await importCompany()
    const tip = remoteHead('refs/heads/main')
    expect(sh(ws, 'rev-parse', 'refs/heads/main')).toBe(tip)
    expect(sh(ws, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(sh(ws, 'rev-list', '--count', 'main')).toBe(sh(bare, 'rev-list', '--count', 'main'))
    // 沒有 remote、沒有遠端網址、沒有憑證設定
    expect(sh(ws, 'remote')).toBe('')
    const cfg = await readFile(join(ws, '.git', 'config'), 'utf8')
    expect(cfg).not.toMatch(/\[remote|\[credential|url\s*=|extraheader|helper\s*=|file:\/\//i)
    expect(cfg).not.toContain(remotes.replace(/\\/g, '/'))
    expect(await workspaceCredentialProblems(ws)).toEqual([])
    const local = sh(ws, 'config', '--local', '--list').split(/\r?\n/)
    expect(local.filter((l) => /^(remote|credential|url|http|branch)\./.test(l))).toEqual([])
    expect(existsSync(join(ws, '.git', 'FETCH_HEAD'))).toBe(false)
    expect(existsSync(join(ws, '.git', 'pao-import'))).toBe(false)
    // 工作樹就是那個 commit 的檔案，沒有沒追蹤的東西
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    expect((await readdir(ws)).sort()).toEqual(['.git', 'package.json', 'src', 'test'])
    // 只有 main 一個分支（develop 沒有被帶進來）
    expect(sh(ws, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main')
    const rec = (await store.get('acme'))!
    expect(rec.source).toMatchObject({
      provider: 'github',
      repo: REPO,
      baseBranch: 'main',
      baseCommit: tip,
      defaultBranch: 'main',
      fileCount: 4,
      commitCount: 4,
    })
    expect(rec.timeline).toHaveLength(1)
    expect(rec.timeline[0]).toMatchObject({ type: 'source.imported', caseId: null })
    expect(rec.timeline[0]!.text).toContain(REPO)
    // 公司狀態檔裡沒有遠端的路徑或網址
    const raw = await readFile(join(store.companyDir('acme'), 'company.json'), 'utf8')
    expect(raw).not.toContain('file://')
    // 主機上的暫存 clone 用完就刪了
    expect(await readdir(join(dataDir, 'tmp')).catch(() => [])).toEqual([])
    // clone 的是完整歷史的單一分支（沒有 --depth）
    const clone = hostCalls.find((c) => c.command === 'git' && c.args[0] === 'clone')!
    expect(clone.args).toEqual(
      expect.arrayContaining(['--single-branch', '--branch', 'main', '--no-tags']),
    )
    expect(clone.args.join(' ')).not.toMatch(/--depth|--shallow/)
    // GET 公司也看得到來源
    const got = (
      await app.inject({ method: 'GET', url: '/api/companies/acme' })
    ).json() as CompanyResponse
    expect(got.company.source?.repo).toBe(REPO)
  })

  it('指定分支；分支不存在、倉庫不存在：中文說明、404，而且公司與暫存檔都沒有留下', async () => {
    const miss = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: 'x', id: 'acme', source: { repo: REPO, branch: 'nope' } },
    })
    expect(miss.statusCode).toBe(404)
    expect((miss.json() as ApiErrorResponse).error).toMatchObject({
      code: 'IMPORT_BRANCH_NOT_FOUND',
    })
    expect((miss.json() as ApiErrorResponse).error.message).toContain('沒有分支「nope」')
    const none = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: 'x', id: 'acme', source: { repo: `${OWNER}/ghost` } },
    })
    expect(none.statusCode).toBe(404)
    const err = (none.json() as ApiErrorResponse).error
    expect(err.code).toBe('GITHUB_REPO_NOT_FOUND')
    expect(err.message).toContain(`${OWNER}/ghost`)
    // 訊息裡沒有遠端的路徑／網址
    expect(err.message).not.toContain('file://')
    expect(err.message).not.toContain(remotes)
    expect(await store.get('acme')).toBeNull()
    expect(existsSync(store.companyDir('acme'))).toBe(false)
    expect(await readdir(join(dataDir, 'tmp')).catch(() => [])).toEqual([])

    const ws = await importCompany('develop')
    expect(sh(ws, 'rev-parse', 'main')).toBe(remoteHead('refs/heads/develop'))
    expect((await store.get('acme'))!.source).toMatchObject({
      baseBranch: 'develop',
      defaultBranch: 'main',
    })
  })

  it('太大就不匯入（檔案數、歷史大小都有上限），訊息寫出數字與怎麼改上限', async () => {
    await build({ maxFiles: 3 })
    const res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: 'x', id: 'acme', source: { repo: REPO } },
    })
    expect(res.statusCode).toBe(413)
    const err = (res.json() as ApiErrorResponse).error
    expect(err.code).toBe('IMPORT_TOO_LARGE')
    expect(err.message).toMatch(/4 個檔案.*上限 3 個.*PAO_IMPORT_MAX_FILES/)
    expect(await store.get('acme')).toBeNull()
    expect(await readdir(join(dataDir, 'tmp')).catch(() => [])).toEqual([])
  })

  it('真的 GitHub 才會先用 gh 問大小：太大直接不 clone（用假的 gh 與假的主機指令測）', async () => {
    const calls: string[][] = []
    const fake = new ProjectSourceService({
      settings: settings({ remoteBase: 'https://github.com/', maxSizeMb: 1 }),
      dataDir,
      host: async (command, args) => {
        calls.push([command, ...args])
        if (args.includes('api')) return { code: 0, stdout: '204800\n', stderr: '' }
        return { code: 1, stdout: '', stderr: 'should not run' }
      },
      workspaceGit: hostGitRunner((id) => store.workspaceDir(id)),
      hostWorkspaceDir: (id) => store.workspaceDir(id),
      hostGitMode: true,
    })
    await expect(fake.prepareImport({ repo: REPO })).rejects.toMatchObject({
      code: 'IMPORT_TOO_LARGE',
      statusCode: 413,
    })
    // 只問了大小，沒有 ls-remote、沒有 clone
    expect(calls).toHaveLength(1)
    expect(calls[0]!.slice(-4)).toEqual(['api', `repos/${REPO}`, '--jq', '.size'])
  })

  it('git 的錯誤訊息裡有帶憑證的網址：回給使用者的訊息已經遮掉', async () => {
    const leaky = `https://bot:${'gh'}${'p_'}${'Q1w2'.repeat(9)}@github.com/${REPO}.git`
    const fake = new ProjectSourceService({
      settings: settings(),
      dataDir,
      host: async () => ({
        code: 128,
        stdout: '',
        stderr: `fatal: unable to access '${leaky}/': SSL certificate problem`,
      }),
      workspaceGit: hostGitRunner((id) => store.workspaceDir(id)),
      hostWorkspaceDir: (id) => store.workspaceDir(id),
      hostGitMode: true,
    })
    const err = (await fake.prepareImport({ repo: REPO }).catch((e: unknown) => e)) as ServiceError
    expect(err).toBeInstanceOf(ServiceError)
    expect(err.message).not.toContain('Q1w2')
    expect(err.message).toContain('***')
  })

  it('沒有工作區的 git（沒開 Docker、也沒設 PAO_WORKSPACE_GIT=host）：說清楚不能匯入', async () => {
    const none = new ProjectSourceService({
      settings: settings(),
      dataDir,
      workspaceGit: null,
      hostWorkspaceDir: (id) => store.workspaceDir(id),
      hostGitMode: false,
    })
    expect(none.status().reason).toContain('PAO_WORKSPACE_GIT=host')
    await expect(none.prepareImport({ repo: REPO })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNAVAILABLE',
    })
  })

  it('Docker 模式：放進工作區的 git 指令都經過 docker exec --workdir /workspace（用假的 docker 把指令轉到主機的 git 跑）', async () => {
    const ws = join(root, 'docker-ws')
    await mkdir(ws, { recursive: true })
    // 容器模式開公司時平台已經初始化過（main＋空的初始提交）
    sh(ws, 'init', '-q', '-b', 'main')
    sh(ws, ...ID, 'commit', '-q', '--allow-empty', '-m', '初始化公司工作區')
    const dockerCalls: string[][] = []
    const docker: CommandRunner = (command, args) => {
      dockerCalls.push([command, ...args])
      const i = args.indexOf('git')
      return hostGitRunner(() => ws)('acme', args.slice(i + 1), null)
    }
    const svc = new ProjectSourceService({
      settings: settings(),
      dataDir,
      workspaceGit: dockerGitRunner({
        dockerBin: 'docker',
        run: docker,
        containerName: (id) => `pao-company-${id}`,
        containerWorkspace: '/workspace',
      }),
      hostWorkspaceDir: () => ws,
      hostGitMode: false,
    })
    const prepared = await svc.prepareImport({ repo: REPO })
    await svc.seedWorkspace('acme', prepared)
    await svc.discard(prepared)
    expect(sh(ws, 'rev-parse', 'main')).toBe(remoteHead('refs/heads/main'))
    expect(await workspaceCredentialProblems(ws)).toEqual([])
    expect(dockerCalls.length).toBeGreaterThanOrEqual(3)
    for (const c of dockerCalls) {
      expect(c.slice(0, 6)).toEqual([
        'docker',
        'exec',
        '--workdir',
        '/workspace',
        'pao-company-acme',
        'git',
      ])
      // 進容器的指令裡沒有遠端的網址（只有工作區裡的相對路徑）
      expect(c.join(' ')).not.toMatch(/file:\/\/|https?:\/\//)
    }
    const fetch = dockerCalls.find((c) => c.includes('fetch'))!
    expect(fetch).toContain('.git/pao-import/import.bundle')
    // 容器裡的工作區還沒初始化（容器沒啟動）就不能匯入
    const empty = join(root, 'docker-empty')
    const svc2 = new ProjectSourceService({
      settings: settings(),
      dataDir,
      workspaceGit: hostGitRunner(() => empty),
      hostWorkspaceDir: () => empty,
      hostGitMode: false,
    })
    const p2 = await svc2.prepareImport({ repo: REPO })
    await expect(svc2.seedWorkspace('acme', p2)).rejects.toMatchObject({
      code: 'IMPORT_SEED_FAILED',
    })
    await svc2.discard(p2)
  })
})

describe('推回：預覽', () => {
  it('列出會推的 commit 與改動的檔案；沒有新的 commit 就不能推；不是匯入的公司 409', async () => {
    const ws = await importCompany()
    addCase('case-1', 'closed')
    let p = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(p).toMatchObject({ canPush: false, commits: [], files: [], partial: false })
    expect(p.reason).toContain('沒有東西可以推')

    await commitFile(
      ws,
      'src/sum.js',
      'export const sum = (a, b) => Number(a) + Number(b)\n',
      '修正：加總先轉數字',
    )
    await commitFile(ws, 'docs/notes.md', '# 說明\n', '文件：說明')
    p = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(p).toMatchObject({
      repo: REPO,
      baseBranch: 'main',
      baseCommit: remoteHead('refs/heads/main'),
      headCommit: sh(ws, 'rev-parse', 'main'),
      branch: 'pao/case-1-speed-up-report',
      partial: false,
      canPush: true,
      reason: null,
      secretFindings: [],
      pullRequest: null,
    })
    expect(p.commits.map((c) => c.subject)).toEqual(['文件：說明', '修正：加總先轉數字'])
    expect(p.files).toEqual([
      { status: 'A', path: 'docs/notes.md' },
      { status: 'M', path: 'src/sum.js' },
    ])
    // 預覽不碰遠端
    expect(hostCalls.filter((c) => c.args.includes('push') || c.args[0] === 'clone')).toHaveLength(
      1,
    )

    await service.create({ name: '自己開的', id: 'plain' })
    cases.set('case-9', { ...addCase('case-9', 'closed'), companyId: 'plain' })
    const no = await app.inject({ method: 'GET', url: '/api/cases/case-9/pr/preview' })
    expect(no.statusCode).toBe(409)
    expect((no.json() as ApiErrorResponse).error.code).toBe('PR_NO_SOURCE')
    expect(
      (await app.inject({ method: 'GET', url: '/api/cases/..%2Fx/pr/preview' })).statusCode,
    ).toBe(400)
    expect(
      (await app.inject({ method: 'GET', url: '/api/cases/case-404/pr/preview' })).statusCode,
    ).toBe(404)
  })

  it('分支名稱：pao/<案件 id>-<標題裡的英數>；標題沒有英數就用 case', () => {
    expect(prBranchName('case-abc', 'Speed up Report!!  v2')).toBe(
      'pao/case-abc-speed-up-report-v2',
    )
    expect(prBranchName('case-abc', '加快報表')).toBe('pao/case-abc-case')
    expect(prBranchName('case-abc', 'x'.repeat(80))).toBe(`pao/case-abc-${'x'.repeat(30)}`)
  })
})

describe('推回：開新分支、開 PR', () => {
  async function pushed(): Promise<{ ws: string; baseTip: string; branch: string }> {
    const ws = await importCompany()
    addCase('case-1', 'closed')
    await commitFile(
      ws,
      'src/sum.js',
      'export const sum = (a, b) => Number(a) + Number(b)\n',
      '修正：加總先轉數字',
    )
    return { ws, baseTip: remoteHead('refs/heads/main'), branch: 'pao/case-1-speed-up-report' }
  }

  it('結案的案件：只推新分支 pao/<案件>-<標題>、目標分支沒有動、用假的 gh 開 PR、PR 網址記在案件與公司時間軸', async () => {
    const { ws, baseTip, branch } = await pushed()
    const c = cases.get('case-1')!
    c.workItems = []
    hostCalls = []
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(res.statusCode, res.body).toBe(201)
    const out = res.json() as PushPrResponse
    const head = sh(ws, 'rev-parse', 'main')
    expect(out).toMatchObject({ pushed: true, created: true })
    expect(out.pullRequest).toMatchObject({
      url: `https://github.example.invalid/${REPO}/pull/1`,
      repo: REPO,
      branch,
      baseBranch: 'main',
      commit: head,
      partial: false,
      pushes: 1,
    })
    // 遠端：新分支是工作區 main 的 commit；目標分支與其他分支都沒有動
    expect(remoteHead(`refs/heads/${branch}`)).toBe(head)
    expect(remoteHead('refs/heads/main')).toBe(baseTip)
    expect(sh(bare, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual([
      'refs/heads/develop',
      'refs/heads/main',
      `refs/heads/${branch}`,
    ])
    // 推的指令：只推這一個分支，沒有強制、沒有推目標分支
    const pushes = hostCalls.filter((x) => x.command === 'git' && x.args[0] === 'push')
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.args).toEqual([
      'push',
      '--quiet',
      'origin',
      `refs/heads/${branch}:refs/heads/${branch}`,
    ])
    for (const call of hostCalls) {
      expect(
        call.args.some((a) =>
          /^(--force|-f|--force-with-lease.*|--mirror|--all|--delete|-d)$/.test(a),
        ),
      ).toBe(false)
      expect(call.args.some((a) => a.startsWith('+'))).toBe(false)
    }
    // gh：先看有沒有開著的 PR，再開一個對 main 的 PR
    const st = ghState()
    expect(st.calls!.map((x) => x.slice(0, 2))).toEqual([
      ['pr', 'list'],
      ['pr', 'create'],
    ])
    expect(st.created![0]).toMatchObject({
      repo: REPO,
      base: 'main',
      head: branch,
      title: 'Speed up report 加快報表',
    })
    const body = st.created![0]!.body
    expect(body).toContain('把報表變快')
    expect(body).toContain('工作項目')
    expect(body).toContain('平台只推這個新分支，沒有動目標分支')
    expect(body).not.toMatch(/https?:\/\//)
    // 記在案件上、公司時間軸
    expect(c.pullRequest).toEqual(out.pullRequest)
    const rec = (await store.get('acme'))!
    expect(rec.timeline.map((t) => t.type)).toEqual(['source.imported', 'pr.pushed'])
    expect(rec.timeline[1]).toMatchObject({ caseId: 'case-1' })
    expect(rec.timeline[1]!.text).toContain(out.pullRequest.url)
    // 工作區還是沒有 remote、沒有憑證；暫存的東西都刪了
    expect(sh(ws, 'remote')).toBe('')
    expect(await workspaceCredentialProblems(ws)).toEqual([])
    expect(await readdir(join(dataDir, 'tmp')).catch(() => [])).toEqual([])
    expect(await readdir(join(ws, '.git', 'pao-export')).catch(() => [])).toEqual([])
    // 預覽看得到 PR
    const p = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(p.pullRequest?.url).toBe(out.pullRequest.url)
  })

  it('還沒結案的案件：預設不推（409）；明確說 partial 才推，PR 標成還沒完成', async () => {
    const { branch } = await pushed()
    cases.get('case-1')!.status = 'active'
    const no = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(no.statusCode).toBe(409)
    expect((no.json() as ApiErrorResponse).error.code).toBe('PR_CASE_NOT_FINISHED')
    expect(remoteHas(`refs/heads/${branch}`)).toBe(false)
    expect((await store.get('acme'))!.timeline.at(-1)).toMatchObject({
      type: 'pr.failed',
      caseId: 'case-1',
    })
    expect(caseNotes.at(-1)).toMatchObject({ caseId: 'case-1', type: 'pr.failed' })
    const yes = await app.inject({
      method: 'POST',
      url: '/api/cases/case-1/pr',
      payload: { partial: true },
    })
    expect(yes.statusCode).toBe(201)
    expect((yes.json() as PushPrResponse).pullRequest.partial).toBe(true)
    const made = ghState().created![0]!
    expect(made.title.startsWith('（還沒完成）')).toBe(true)
    expect(made.body).toContain('還沒完成的版本')
    // 等你點頭結案也算完成的成果
    cases.get('case-1')!.status = 'waiting_close_approval'
    const p = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(p.partial).toBe(false)
  })

  it('同一個案件再推一次：只把同一個分支往前推（fast-forward）、沿用原本的 PR；沒有新的 commit 就不推', async () => {
    const { ws, baseTip, branch } = await pushed()
    const first = (
      await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    ).json() as PushPrResponse
    // 沒有新的 commit：不推、不重開 PR
    const same = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(same.statusCode).toBe(200)
    expect(same.json()).toMatchObject({ pushed: false, created: false })
    await commitFile(
      ws,
      'src/sum.js',
      'export const sum = (a, b) => Number(a) + Number(b) // v2\n',
      '優化：再快一點',
    )
    const again = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(again.statusCode).toBe(200)
    const out = again.json() as PushPrResponse
    expect(out).toMatchObject({ pushed: true, created: false })
    expect(out.pullRequest).toMatchObject({ url: first.pullRequest.url, branch, pushes: 3 })
    expect(out.pullRequest.createdAt).toBe(first.pullRequest.createdAt)
    expect(remoteHead(`refs/heads/${branch}`)).toBe(sh(ws, 'rev-parse', 'main'))
    // 前一次推的 commit 還在新的歷史上（往前推，不是蓋掉）
    sh(bare, 'merge-base', '--is-ancestor', first.pullRequest.commit, `refs/heads/${branch}`)
    expect(remoteHead('refs/heads/main')).toBe(baseTip)
    expect(ghState().created).toHaveLength(1)
  })

  it('遠端的分支被別人改過（不是 fast-forward）：不強制推，409，遠端不變', async () => {
    const { ws, branch } = await pushed()
    await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    // 有人直接在遠端的那個分支上加了一個 commit
    const other = join(root, 'other')
    sh(root, 'clone', '-q', '--branch', branch, bare, other)
    await commitFile(other, 'hotfix.txt', 'x\n', '別人直接改的')
    sh(other, 'push', '-q', 'origin', branch)
    const theirs = remoteHead(`refs/heads/${branch}`)
    await commitFile(ws, 'src/sum.js', '// 另一個方向\n', '優化：另一個方向')
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ApiErrorResponse).error.code).toBe('PR_NOT_FAST_FORWARD')
    expect(remoteHead(`refs/heads/${branch}`)).toBe(theirs)
  })

  it('遠端本來就有同名的分支、不是這個案件推的：不蓋掉，409', async () => {
    const { branch } = await pushed()
    sh(bare, 'branch', branch, 'main')
    const before = remoteHead(`refs/heads/${branch}`)
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ApiErrorResponse).error.code).toBe('PR_BRANCH_EXISTS')
    expect(remoteHead(`refs/heads/${branch}`)).toBe(before)
    expect(cases.get('case-1')!.pullRequest).toBeNull()
    expect(ghState().created ?? []).toEqual([])
  })

  it('分支推上去了但 gh 開 PR 失敗：說清楚；再按一次不會重複推、只補開 PR', async () => {
    const { ws, branch } = await pushed()
    await setGhState({ failCreate: true })
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ApiErrorResponse).error.code).toBe('PR_CREATE_FAILED')
    expect(remoteHead(`refs/heads/${branch}`)).toBe(sh(ws, 'rev-parse', 'main'))
    expect(cases.get('case-1')!.pullRequest).toMatchObject({ url: '', branch, pushes: 1 })
    await setGhState({ failCreate: false })
    const again = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(again.statusCode).toBe(201)
    expect(again.json()).toMatchObject({ pushed: false, created: true })
    expect(cases.get('case-1')!.pullRequest!.url).toContain('/pull/1')
  })

  it('推之前允許清單被關掉、或這個 owner 被拿掉：不能推', async () => {
    await pushed()
    const svc = new ProjectSourceService({
      settings: settings({ allowedOwners: [] }),
      dataDir,
      workspaceGit: hostGitRunner((id) => store.workspaceDir(id)),
      hostWorkspaceDir: (id) => store.workspaceDir(id),
      hostGitMode: true,
      companies: store,
      getCase: (id) => cases.get(id)!,
    })
    await expect(svc.push('case-1', {})).rejects.toMatchObject({
      code: 'GITHUB_DISABLED',
      statusCode: 403,
    })
    await expect(svc.preview('case-1')).rejects.toMatchObject({ code: 'GITHUB_DISABLED' })
  })
})

describe('推回：平台自己的文件預設不推（#103）', () => {
  const PLATFORM = [
    '-c',
    'user.name=Pixel AI Office',
    '-c',
    'user.email=platform@pixel-ai-office.invalid',
  ]
  const BRANCH = 'pao/case-1-speed-up-report'

  /** 平台替 agent commit 文件（跟 workspaceGit 用同一個身分） */
  async function platformCommit(dir: string, files: Record<string, string>, message: string) {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(dir, path, '..'), { recursive: true })
      await writeFile(join(dir, path), content)
      sh(dir, '-c', 'core.autocrlf=false', 'add', '-f', '--', path)
    }
    sh(dir, ...PLATFORM, 'commit', '-q', '-m', message)
  }

  /** 匯入之前，來源倉庫本來就有的檔案 */
  async function addToRemote(files: Record<string, string>): Promise<void> {
    const seed = join(root, 'seed')
    for (const [path, content] of Object.entries(files)) {
      await commitFile(seed, path, content, `原本就有：${path}`)
    }
    sh(seed, 'push', '-q', bare, 'main')
  }

  const DOCS = [
    'docs/cases/case-1/交接文件.md',
    'docs/requirements/speed-up.md',
    'verification/baseline.md',
  ]

  /** 一個做完的案件：工程師改了程式、加了專案自己的說明；平台 commit 了三份自己的文件 */
  async function finishedCase(): Promise<string> {
    const ws = await importCompany()
    addCase('case-1', 'closed')
    await platformCommit(ws, { 'verification/baseline.md': '# 基準\n' }, '文件：基準')
    await platformCommit(ws, { 'docs/requirements/speed-up.md': '# 需求\n' }, '文件：需求')
    await commitFile(
      ws,
      'src/sum.js',
      'export const sum = (a, b) => Number(a) + Number(b)\n',
      '修正：加總',
    )
    await commitFile(ws, 'docs/notes.md', '# 專案自己的說明\n', '文件：說明')
    await platformCommit(ws, { 'docs/cases/case-1/交接文件.md': '# 交接\n' }, '文件：交接')
    return ws
  }

  const tree = (ref: string): string[] =>
    sh(bare, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', ref).split('\n').sort()
  const push = (payload: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload })
  const noForce = (): void => {
    const pushes = hostCalls.filter((c) => c.command === 'git' && c.args.includes('push'))
    expect(pushes.length).toBeGreaterThan(0)
    for (const p of pushes) {
      expect(
        p.args.some((a) => /^(--force|-f|--force-with-lease.*|--mirror|--delete|-d)$/.test(a)),
      ).toBe(false)
      expect(p.args.some((a) => a.startsWith('+'))).toBe(false)
      expect(p.args.at(-1)).toBe(`refs/heads/${BRANCH}:refs/heads/${BRANCH}`)
    }
  }

  it('預覽列出會留下來不推的檔案（只有平台文件位置底下、匯入之後才新增的）；專案自己的新文件不在裡面', async () => {
    await finishedCase()
    const p = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(p.platformDocs).toEqual(DOCS)
    expect(p.platformDocsTruncated).toBe(false)
    expect(p.files.map((f) => f.path)).toEqual(
      expect.arrayContaining([...DOCS, 'docs/notes.md', 'src/sum.js']),
    )
    expect(p.canPush).toBe(true)
  })

  it('預設：推上去的分支沒有平台文件（多一個只刪那些檔案的 commit）；工作區的歷史原封不動、目標分支沒動、沒有強制推', async () => {
    const ws = await finishedCase()
    const head = sh(ws, 'rev-parse', 'main')
    const baseTip = remoteHead('refs/heads/main')
    hostCalls = []
    const res = await push()
    expect(res.statusCode, res.body).toBe(201)
    const out = res.json() as PushPrResponse
    const tip = remoteHead(`refs/heads/${BRANCH}`)
    expect(out.pullRequest).toMatchObject({
      commit: head,
      branchTip: tip,
      excludedFiles: 3,
      includePlatformDocs: false,
    })
    // 分支的最後一個 commit 接在工作區 main 的 commit 後面，只刪了那三個檔案
    expect(tip).not.toBe(head)
    expect(sh(bare, 'rev-parse', `${tip}^`)).toBe(head)
    expect(sh(bare, 'rev-list', '--parents', '-n', '1', tip).split(' ')).toHaveLength(2)
    expect(
      sh(bare, '-c', 'core.quotePath=false', 'diff', '--name-status', '--no-renames', head, tip)
        .split('\n')
        .sort(),
    ).toEqual(DOCS.map((d) => `D\t${d}`))
    const files = tree(tip)
    for (const d of DOCS) expect(files).not.toContain(d)
    expect(files).toEqual(expect.arrayContaining(['docs/notes.md', 'src/sum.js', 'package.json']))
    expect(sh(bare, 'log', '-1', '--format=%s', tip)).toContain(
      '平台自己的文件不放進這個分支（3 個檔案',
    )
    // PR 會看到的改動（目標分支…新分支）裡沒有平台文件
    expect(
      sh(bare, '-c', 'core.quotePath=false', 'diff', '--name-only', `${baseTip}...${tip}`)
        .split('\n')
        .sort(),
    ).toEqual(['docs/notes.md', 'src/sum.js'])
    // 其他都沒動
    expect(remoteHead('refs/heads/main')).toBe(baseTip)
    expect(sh(ws, 'rev-parse', 'main')).toBe(head)
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    for (const d of DOCS) expect(existsSync(join(ws, d)), d).toBe(true)
    noForce()
    expect(ghState().created?.[0]?.body).toContain('3 個檔案）沒有放進這個分支')
    // 再按一次：遠端已經是這個內容，不推、不多做 commit
    hostCalls = []
    const again = (await push()).json() as PushPrResponse
    expect(again).toMatchObject({ pushed: false, created: false })
    expect(remoteHead(`refs/heads/${BRANCH}`)).toBe(tip)
    expect(hostCalls.some((c) => c.command === 'git' && c.args.includes('push'))).toBe(false)
  })

  it('勾「連平台文件一起推」：推的就是工作區 main 的 commit，文件都在', async () => {
    const ws = await finishedCase()
    const head = sh(ws, 'rev-parse', 'main')
    const out = (await push({ includePlatformDocs: true })).json() as PushPrResponse
    expect(out.pullRequest).toMatchObject({
      commit: head,
      branchTip: head,
      excludedFiles: 0,
      includePlatformDocs: true,
    })
    expect(remoteHead(`refs/heads/${BRANCH}`)).toBe(head)
    expect(tree(head)).toEqual(expect.arrayContaining(DOCS))
    expect(ghState().created?.[0]?.body).not.toContain('沒有放進這個分支')
    // includePlatformDocs 要是布林值
    expect((await push({ includePlatformDocs: 'yes' })).statusCode).toBe(400)
  })

  it('匯入時就有的檔案與專案自己的文件資料夾永遠不碰：改過照推；那個資料夾裡工程師新增的也照推，只有平台 commit 新增的留下', async () => {
    await addToRemote({
      'docs/architecture/overview.md': '# 專案原本的架構說明\n',
      'verification/README.md': '# 專案原本的驗證說明\n',
    })
    const ws = await importCompany()
    addCase('case-1', 'closed')
    // 平台的文件 commit 改了原本就有的檔案（文件部門更新）、也新增了一份
    await platformCommit(
      ws,
      {
        'docs/architecture/overview.md': '# 專案原本的架構說明\n\n更新過\n',
        'docs/architecture/speed-up.md': '# 這個案件的架構\n',
        'verification/wi-1.md': '# 驗證報告\n',
      },
      '文件：架構與驗證',
    )
    // 工程師自己在專案的文件資料夾加了一份
    await commitFile(ws, 'docs/architecture/caching.md', '# 快取怎麼做\n', '文件：快取說明')
    await commitFile(ws, 'src/sum.js', 'export const sum = (a, b) => a + b + 0\n', '修正')
    const p = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(p.platformDocs).toEqual(['docs/architecture/speed-up.md', 'verification/wi-1.md'])
    hostCalls = []
    expect((await push()).statusCode).toBe(201)
    const tip = remoteHead(`refs/heads/${BRANCH}`)
    const files = tree(tip)
    expect(files).toEqual(
      expect.arrayContaining([
        'docs/architecture/overview.md',
        'docs/architecture/caching.md',
        'verification/README.md',
      ]),
    )
    expect(files).not.toContain('docs/architecture/speed-up.md')
    expect(files).not.toContain('verification/wi-1.md')
    // 原本就有的檔案：推上去的是改過的內容，不是被拿掉、也不是被還原
    expect(sh(bare, 'show', `${tip}:docs/architecture/overview.md`)).toContain('更新過')
    expect(sh(bare, 'show', `${tip}:verification/README.md`)).toBe('# 專案原本的驗證說明')
    noForce()
  })

  it('推過之後案件又有新的 commit 與新的平台文件：分支只往前（接在上次推的後面），新舊平台文件都不在', async () => {
    const ws = await finishedCase()
    await push()
    const tip1 = remoteHead(`refs/heads/${BRANCH}`)
    await commitFile(
      ws,
      'src/sum.js',
      'export const sum = (a, b) => Number(a) + Number(b) // v2\n',
      '修正：v2',
    )
    await platformCommit(ws, { 'docs/handover/speed-up.md': '# 交接\n' }, '文件：交接 v2')
    const head2 = sh(ws, 'rev-parse', 'main')
    hostCalls = []
    const out = (await push()).json() as PushPrResponse
    expect(out).toMatchObject({ pushed: true, created: false })
    expect(out.pullRequest).toMatchObject({ commit: head2, excludedFiles: 4, pushes: 2 })
    const tip2 = remoteHead(`refs/heads/${BRANCH}`)
    expect(out.pullRequest.branchTip).toBe(tip2)
    // 遠端上次的 commit 還在歷史上（沒有改寫），工作區新的 commit 也在
    sh(bare, 'merge-base', '--is-ancestor', tip1, tip2)
    sh(bare, 'merge-base', '--is-ancestor', head2, tip2)
    const files = tree(tip2)
    for (const d of [...DOCS, 'docs/handover/speed-up.md']) expect(files).not.toContain(d)
    expect(sh(bare, 'show', `${tip2}:src/sum.js`)).toContain('v2')
    noForce()
  })

  it('先連文件一起推、之後改成不推：接著多一個刪掉那些檔案的 commit（不改寫已經推上去的）；反過來也只往前', async () => {
    const ws = await finishedCase()
    const head = sh(ws, 'rev-parse', 'main')
    await push({ includePlatformDocs: true })
    expect(remoteHead(`refs/heads/${BRANCH}`)).toBe(head)
    hostCalls = []
    const off = (await push()).json() as PushPrResponse
    const tip = remoteHead(`refs/heads/${BRANCH}`)
    expect(off).toMatchObject({ pushed: true })
    expect(sh(bare, 'rev-parse', `${tip}^`)).toBe(head)
    for (const d of DOCS) expect(tree(tip)).not.toContain(d)
    noForce()
    hostCalls = []
    const on = (await push({ includePlatformDocs: true })).json() as PushPrResponse
    const tip3 = remoteHead(`refs/heads/${BRANCH}`)
    expect(on.pullRequest).toMatchObject({ branchTip: tip3, excludedFiles: 0 })
    expect(sh(bare, 'rev-parse', `${tip3}^`)).toBe(tip)
    expect(tree(tip3)).toEqual(expect.arrayContaining(DOCS))
    noForce()
  })

  it('平台推過（拿掉文件）之後有人直接改了那個分支：照樣不強制推，409，遠端不變', async () => {
    await finishedCase()
    await push()
    const other = join(root, 'other-b')
    sh(root, 'clone', '-q', '--branch', BRANCH, bare, other)
    await commitFile(other, 'hotfix.txt', '別人改的\n', '別人直接改')
    sh(other, 'push', '-q', 'origin', BRANCH)
    const theirs = remoteHead(`refs/heads/${BRANCH}`)
    const res = await push()
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: { code: string } }).error.code).toBe('PR_NOT_FAST_FORWARD')
    expect(remoteHead(`refs/heads/${BRANCH}`)).toBe(theirs)
  })

  it('匯入時偵測環境：倉庫有 pyproject.toml 與 compose 裡的 postgres → 提議 python＋postgres；沒指定就照偵測到的，指定了就照指定的，偵測結果都記著', async () => {
    await addToRemote({
      'pyproject.toml': '[project]\nname = "sample"\n',
      'docker-compose.yml': 'services:\n  db:\n    image: postgres:16\n',
    })
    // 先看（不建立任何東西）
    const detect = await app.inject({
      method: 'POST',
      url: '/api/github/detect-environment',
      payload: { repo: REPO },
    })
    expect(detect.statusCode, detect.body).toBe(200)
    const d = detect.json() as DetectEnvironmentResponse
    expect(d).toMatchObject({ repo: REPO, branch: 'main', commit: remoteHead('refs/heads/main') })
    expect(d.detection.envs).toEqual(['python', 'postgres'])
    expect(d.detection.reasons).toEqual([
      { env: 'python', file: 'pyproject.toml', reason: '有 pyproject.toml（Python 專案的設定檔）' },
      { env: 'postgres', file: 'docker-compose.yml', reason: 'compose 檔用了 postgres:16 映像檔' },
    ])
    expect(await store.list()).toEqual([])
    expect(existsSync(join(dataDir, 'tmp')) ? await readdir(join(dataDir, 'tmp')) : []).toEqual([])
    // 沒指定環境：照偵測到的
    await importCompany()
    const auto = (await store.get('acme'))!
    expect(auto.environment.envs).toEqual(['python', 'postgres'])
    expect(auto.environment.detected?.envs).toEqual(['python', 'postgres'])
    expect(auto.timeline[0]!.text).toContain('從倉庫內容看出需要的選用環境：Python、PostgreSQL')
    // 使用者改掉（只要 python）：照他選的，偵測到的照樣記著
    const res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: '第二家', id: 'acme2', source: { repo: REPO }, envs: ['python'] },
    })
    expect(res.statusCode, res.body).toBe(201)
    const chosen = (await store.get('acme2'))!
    expect(chosen.environment.envs).toEqual(['python'])
    expect(chosen.environment.detected?.envs).toEqual(['python', 'postgres'])
    expect(chosen.timeline[0]!.text).toContain('這家公司用的是「基礎環境＋Python」')
    // 不在允許清單的倉庫：偵測也不行（跟匯入同一套檢查）
    const no = await app.inject({
      method: 'POST',
      url: '/api/github/detect-environment',
      payload: { repo: 'someone-else/x' },
    })
    expect(no.statusCode).toBe(403)
  })

  it('規則本身（純函式）：三個條件——匯入後才新增、在平台文件位置、那個位置原本不存在或是平台 commit 新增的', () => {
    const added = [
      'docs/requirements/a.md',
      'docs/architecture/platform.md',
      'docs/architecture/engineer.md',
      'docs/notes.md',
      'docs/requirementsX/b.md',
      'src/docs/plans/c.md',
      'verification/r.md',
      'prototype/index.html',
    ]
    expect(
      platformDocsToExclude({
        added,
        dirsInBase: new Set(['docs/architecture']),
        addedByPlatform: new Set(['docs/architecture/platform.md']),
      }),
    ).toEqual([
      'docs/architecture/platform.md',
      'docs/requirements/a.md',
      'prototype/index.html',
      'verification/r.md',
    ])
    expect(platformDocDirOf('docs/cases/case-1/x.md')).toBe('docs/cases')
    expect(platformDocDirOf('docs/casesX/x.md')).toBeNull()
    expect(platformDocDirOf('verification')).toBeNull()
  })
})

describe('推回前的機密掃描：只掃新的 commit', () => {
  it('匯入進來的舊歷史裡有長得像 token 的測試資料：不擋（那不是這個案件加的）', async () => {
    const ws = await importCompany()
    addCase('case-1', 'closed')
    // 確認舊歷史裡真的有會被整個倉庫掃描抓到的東西
    expect(sh(ws, 'grep', '-l', 'DEPLOY_', 'main', '--', 'test/fixtures')).toContain(
      'sample.env.txt',
    )
    // 新的 commit 改到同一個資料夾、也刪掉舊的那一行（刪掉不算加進去）
    await commitFile(ws, 'test/fixtures/sample.env.txt', 'PLACEHOLDER=1\n', '測試：改測試資料')
    await commitFile(ws, 'src/sum.js', '// ok\n', '修正')
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(res.statusCode, res.body).toBe(201)
  })

  it('新的 commit 加了 token：409，只回路徑、規則、commit，不含內容；什麼都沒推', async () => {
    const ws = await importCompany()
    addCase('case-1', 'closed')
    const base = sh(ws, 'rev-parse', 'main')
    await commitFile(ws, 'src/config.js', `export const key = '${FAKE_TOKEN}'\n`, '功能：設定')
    await commitFile(ws, '.env', 'A=1\n', '功能：環境檔')
    // 後來的 commit 把 token 拿掉也沒用：那個 commit 還是會被推上去
    await commitFile(
      ws,
      'src/config.js',
      'export const key = process.env.KEY\n',
      '修正：改讀環境變數',
    )
    const scan = await scanRangeForSecrets(
      (args) => hostGitRunner(() => ws)('acme', args, null),
      base,
      sh(ws, 'rev-parse', 'main'),
    )
    expect(scan.scannedCommits).toBe(3)
    expect(scan.findings.map((f) => `${f.rule}:${f.path}`)).toEqual([
      'claude-token:src/config.js',
      'env-file:.env',
    ])
    const prev = (
      await app.inject({ method: 'GET', url: '/api/cases/case-1/pr/preview' })
    ).json() as PrPreviewResponse
    expect(prev.canPush).toBe(false)
    expect(prev.secretFindings).toHaveLength(2)
    const res = await app.inject({ method: 'POST', url: '/api/cases/case-1/pr', payload: {} })
    expect(res.statusCode).toBe(409)
    const err = (res.json() as ApiErrorResponse).error
    expect(err.code).toBe('PR_BLOCKED_SECRETS')
    const details = err.details as {
      findings: Array<{ path: string; rule: string; where: string; commit: string }>
    }
    expect(details.findings.map((f) => f.path).sort()).toEqual(['.env', 'src/config.js'])
    expect(
      details.findings.every((f) => f.where === 'history' && /^[0-9a-f]{12}$/.test(f.commit)),
    ).toBe(true)
    expect(res.body).not.toContain(FAKE_TOKEN)
    expect(res.body).not.toContain('Z9y8')
    // 沒有 clone、沒有 push、沒有 gh
    expect(remoteHas('refs/heads/pao/case-1-speed-up-report')).toBe(false)
    expect(ghState().calls ?? []).toEqual([])
    const rec = (await store.get('acme'))!
    expect(rec.timeline.at(-1)).toMatchObject({ type: 'pr.blocked', caseId: 'case-1' })
    expect(JSON.stringify(rec.timeline)).not.toContain('Z9y8')
    expect(caseNotes.at(-1)).toMatchObject({ type: 'pr.blocked' })
  })
})

describe('憑證只在主機：agent 的程序拿不到', () => {
  const job: RunnerJob = { v: 1, runId: 'r-abc-1', mode: 'fake', prompt: '做事', cwd: '/workspace' }
  const hostEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    GH_TOKEN: `${'gh'}${'o_'}${'x1'.repeat(18)}`,
    GITHUB_TOKEN: `${'gh'}${'p_'}${'y2'.repeat(18)}`,
    GH_ENTERPRISE_TOKEN: 'ent-token-value-000',
    GITHUB_ENTERPRISE_TOKEN: 'ent-token-value-111',
    GIT_ASKPASS: '/usr/local/bin/askpass',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    GIT_SSH_COMMAND: 'ssh -i /home/u/.ssh/id_ed25519',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic abcdef',
    GIT_CONFIG_PARAMETERS: "'credential.helper=store'",
  }

  it('子程序的環境變數：GitHub 的 token 與會帶出 git 憑證的變數都拿掉了', () => {
    const env = buildChildEnv(hostEnv, { passOauthToken: false })
    for (const name of [
      ...SECRET_ENV_NAMES,
      ...GIT_CREDENTIAL_ENV_NAMES,
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
    ]) {
      expect(env[name], name).toBeUndefined()
    }
    expect(env.PATH).toBe('/usr/bin')
    // 給這次工作的環境變數只有 PAO_RUN_ID 與連接埠
    expect(Object.keys(runEnv({ ...job, ports: { base: 20000, count: 20 } })).sort()).toEqual([
      'PAO_PORT_BASE',
      'PAO_PORT_COUNT',
      'PAO_RUN_ID',
      'PORT',
    ])
  })

  it('docker exec 的參數與環境：沒有任何 GitHub token 的名稱或值', () => {
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/opt/agent-runner/dist/main.js',
      workdir: '/workspace',
      auth: 'none',
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      baseEnv: hostEnv,
    })
    const { args, env } = launcher.prepare({
      containerName: 'pao-company-acme',
      job: { ...job, ports: { base: 20000, count: 20 } },
    } as Parameters<DockerExecLauncher['prepare']>[0])
    const text = `${args.join(' ')} ${JSON.stringify(env)}`
    for (const v of Object.values(hostEnv)) {
      if (v && v !== '/usr/bin' && v !== '1') expect(text).not.toContain(v)
    }
    expect(text).not.toMatch(/GH_TOKEN|GITHUB_TOKEN|GIT_ASKPASS|SSH_AUTH_SOCK|extraheader/)
  })

  it('匯入之後公司工作區裡找不到任何憑證檔或遠端設定（工作中的 agent 看得到的就是這個資料夾）', async () => {
    const ws = await importCompany()
    const names: string[] = []
    const walk = async (dir: string, rel = ''): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) {
          if (p === '.git/objects') continue
          await walk(join(dir, e.name), p)
        } else names.push(p)
      }
    }
    await walk(ws)
    expect(
      names.filter((n) =>
        /credential|\.netrc|hosts\.yml|id_rsa|id_ed25519|FETCH_HEAD|\.bundle$/i.test(n),
      ),
    ).toEqual([])
    for (const n of names.filter((x) => x.startsWith('.git/') && !x.startsWith('.git/hooks/'))) {
      const body = await readFile(join(ws, n)).catch(() => Buffer.alloc(0))
      if (body.length > 200_000) continue
      expect(body.toString('latin1'), n).not.toMatch(
        /file:\/\/|https?:\/\/[^\s]*@|gh[pousr]_[A-Za-z0-9]{20,}/,
      )
    }
  })
})

describe('PR 內文', () => {
  it('有完成報告、整體驗收、基準、工作項目；網址都拿掉了', () => {
    const c = addCase('case-1', 'waiting_close_approval')
    const iso = new Date(clock).toISOString()
    c.kind = 'optimize'
    c.goals = {
      text: '報表產生時間減半 見 https://example.invalid/issue/7',
      scopes: ['performance'],
    }
    c.baseline = {
      status: 'done',
      commit: null,
      stepId: null,
      handoffId: null,
      commands: [
        {
          kind: 'install',
          command: 'npm ci',
          result: 'pass',
          durationSeconds: 12,
          summary: '',
          failingTests: [],
        },
        {
          kind: 'test',
          command: 'npm test',
          result: 'fail',
          durationSeconds: 3,
          summary: '5 個測試 1 個失敗',
          failingTests: ['test/old.test.js > 舊的壞測試'],
        },
      ],
      testsRunnable: true,
      failingTests: ['test/old.test.js > 舊的壞測試'],
      notVerifiable: [],
      stack: 'Node.js',
      note: '',
      notifiedUser: false,
      startedAt: iso,
      finishedAt: iso,
    }
    const body = buildPrBody(
      c,
      {
        provider: 'github',
        repo: REPO,
        baseBranch: 'main',
        baseCommit: 'a'.repeat(40),
        defaultBranch: 'main',
        importedAt: iso,
        fileCount: 4,
        commitCount: 4,
      },
      { partial: false, head: 'b'.repeat(40) },
    )
    expect(body).toContain('報表產生時間減半')
    expect(body).toContain('基準（開工前在原本的程式上跑的結果）')
    expect(body).toContain('舊的壞測試')
    expect(body).toContain('（還沒有完成報告）')
    expect(body).not.toMatch(/https?:\/\//)
    expect(body).not.toMatch(/Co-Authored-By/i)
  })
})

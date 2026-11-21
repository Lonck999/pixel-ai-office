import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENV_SECTION_TITLE,
  companyRecordSchema,
  containerEnvFor,
  describeCompanyEnvironment,
  envImageBuildArgs,
  envImageTag,
  normalizeEnvs,
  parseEnvProbe,
  pgDatabaseUrl,
  pgRunDatabase,
} from '@pixel-ai-office/shared'
import type { AgentRun, CompanyEnvId, CompanyRecord, EnvProbe } from '@pixel-ai-office/shared'
import { AgentRunManager, PORT_SECTION_TITLE, withRunSections } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import {
  DockerExecLauncher,
  buildDropRunDatabaseArgs,
  buildExecArgs,
  runEnv,
} from '../agents/runnerLauncher.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import { CompanyService, ServiceError } from '../companies/companyService.ts'
import { CompanyStore } from '../companies/companyStore.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { DockerManager } from '../docker/dockerManager.ts'
import {
  composeUsesPostgres,
  detectEnvironments,
  envExampleUsesPostgres,
  packageJsonPostgresDeps,
  prismaUsesPostgres,
} from '../docker/envDetect.ts'
import { EnvImageError, EnvImages, allEnvSets } from '../docker/envImages.ts'
import { baselineEnvLines } from '../flow/flowEngine.ts'
import { FakeDirectory, FakeLauncher, flush, waitFor } from './fakeAgents.ts'
import { FakeDocker } from './fakeDocker.ts'
import { TEMPLATE_DIR } from './flowHarness.ts'

/**
 * 看板 #103：公司容器的環境（docs/20_容器環境說明.md）。
 * 這裡全部用假的 docker（FakeDocker）——真的建映像檔、真的在容器裡跑的檢查記在 docs/20。
 */

const BASE = 'pixel-ai-office/company-base:dev'

/** 一個倉庫的內容（路徑 → 檔案內容） */
function repo(files: Record<string, string>) {
  return {
    list: Object.keys(files),
    read: async (path: string) => files[path] ?? null,
  }
}

describe('從倉庫內容偵測需要的環境', () => {
  it('python：pyproject.toml、requirements*.txt、setup.py、Pipfile 任何一個', async () => {
    for (const file of [
      'pyproject.toml',
      'requirements.txt',
      'requirements-dev.txt',
      'setup.py',
      'Pipfile',
      'backend/requirements.txt',
    ]) {
      const d = await detectEnvironments(repo({ [file]: 'flask\n', 'README.md': '# x' }))
      expect(d.envs, file).toEqual(['python'])
      expect(d.reasons[0]).toMatchObject({ env: 'python', file })
    }
  })

  it('cpp：CMakeLists.txt', async () => {
    const d = await detectEnvironments(repo({ 'CMakeLists.txt': 'project(x)', 'main.cpp': '' }))
    expect(d.envs).toEqual(['cpp'])
    expect(d.reasons).toEqual([{ env: 'cpp', file: 'CMakeLists.txt', reason: '有 CMakeLists.txt' }])
  })

  it('postgres：compose 檔用了 postgres 的映像檔（別的映像檔不算）', async () => {
    const yes = 'services:\n  db:\n    image: "postgres:16-alpine"\n  web:\n    image: nginx\n'
    for (const file of ['docker-compose.yml', 'compose.yaml', 'docker-compose.dev.yml']) {
      const d = await detectEnvironments(repo({ [file]: yes }))
      expect(d.envs, file).toEqual(['postgres'])
      expect(d.reasons[0]?.reason).toContain('postgres:16-alpine')
    }
    expect(composeUsesPostgres('    image: postgis/postgis:16-3.4')).toBe('postgis/postgis:16-3.4')
    expect(composeUsesPostgres('    image: bitnami/postgresql:16')).toBe('bitnami/postgresql:16')
    expect(composeUsesPostgres('    image: mysql:8\n    image: redis')).toBeNull()
    expect(composeUsesPostgres('    # image: postgres:16')).toBeNull()
    const no = await detectEnvironments(
      repo({ 'docker-compose.yml': 'services:\n  db:\n    image: mysql:8\n' }),
    )
    expect(no.envs).toEqual([])
  })

  it('postgres：package.json 的相依套件有 pg／postgres（knex＋pg 也是看 pg）；只有 knex 或 sqlite 不算', async () => {
    const pkg = (deps: Record<string, string>, dev: Record<string, string> = {}) =>
      JSON.stringify({ name: 'x', dependencies: deps, devDependencies: dev })
    expect((await detectEnvironments(repo({ 'package.json': pkg({ pg: '^8' }) }))).envs).toEqual([
      'postgres',
    ])
    expect(
      (await detectEnvironments(repo({ 'package.json': pkg({ knex: '^3', pg: '^8' }) }))).envs,
    ).toEqual(['postgres'])
    expect(
      (await detectEnvironments(repo({ 'packages/api/package.json': pkg({}, { postgres: '^3' }) })))
        .envs,
    ).toEqual(['postgres'])
    expect(
      (
        await detectEnvironments(
          repo({ 'package.json': pkg({ knex: '^3', 'better-sqlite3': '^11' }) }),
        )
      ).envs,
    ).toEqual([])
    expect(packageJsonPostgresDeps('不是 JSON')).toEqual([])
    // node_modules 裡別人的 package.json 不看
    expect(
      (await detectEnvironments(repo({ 'node_modules/pg/package.json': pkg({ pg: '1' }) }))).envs,
    ).toEqual([])
  })

  it('postgres：Prisma 的資料庫是 postgresql；.env.example 的 DATABASE_URL 是 postgres://', async () => {
    const schema = 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n'
    expect((await detectEnvironments(repo({ 'prisma/schema.prisma': schema }))).envs).toEqual([
      'postgres',
    ])
    expect(prismaUsesPostgres('datasource db {\n  provider = "sqlite"\n}')).toBe(false)
    expect(
      (
        await detectEnvironments(
          repo({
            '.env.example':
              '# 設定\nPORT=3000\nDATABASE_URL="postgresql://u:p@localhost:5432/app"\n',
          }),
        )
      ).envs,
    ).toEqual(['postgres'])
    expect(envExampleUsesPostgres('DATABASE_URL=mysql://localhost/app')).toBeNull()
    expect(envExampleUsesPostgres('TEST_DATABASE_URL=postgres://localhost/app')).toBe(
      'TEST_DATABASE_URL',
    )
    // 真的 .env 不看（不該進版控，也不讀）
    expect(
      (await detectEnvironments(repo({ '.env': 'DATABASE_URL=postgres://localhost/app' }))).envs,
    ).toEqual([])
  })

  it('組合：Python 專案＋compose 裡的 postgres＋CMake → 三個都要，順序固定；Python 的 psycopg 也算 postgres', async () => {
    const d = await detectEnvironments(
      repo({
        'native/CMakeLists.txt': 'project(x)',
        'docker-compose.yml': 'services:\n  db:\n    image: postgres:16\n',
        'pyproject.toml':
          '[project]\nname = "x"\ndependencies = ["fastapi", "psycopg[binary]>=3"]\n',
      }),
    )
    expect(d.envs).toEqual(['python', 'postgres', 'cpp'])
    expect(d.reasons.map((r) => r.env).sort()).toEqual(['cpp', 'postgres', 'postgres', 'python'])
    expect(d.reasons.find((r) => r.reason.includes('psycopg'))?.file).toBe('pyproject.toml')
  })

  it('什麼都沒偵測到：純 Node／前端專案 → 基礎環境', async () => {
    const d = await detectEnvironments(
      repo({
        'package.json': JSON.stringify({
          dependencies: { vue: '^3' },
          devDependencies: { vitest: '^4' },
        }),
        'src/main.ts': '',
        'README.md': '這個專案以前用過 Python 與 PostgreSQL',
      }),
    )
    expect(d).toEqual({ envs: [], reasons: [] })
  })
})

describe('映像檔變體：標籤與建置參數', () => {
  it('標籤：基礎映像檔後面接環境名稱，順序固定、不重複；沒有選用環境就是基礎映像檔', () => {
    expect(envImageTag(BASE, [])).toBe(BASE)
    expect(envImageTag(BASE, ['python'])).toBe(`${BASE}-python`)
    expect(envImageTag(BASE, ['postgres', 'python'])).toBe(`${BASE}-python-postgres`)
    expect(envImageTag(BASE, ['cpp', 'postgres', 'python', 'cpp'])).toBe(
      `${BASE}-python-postgres-cpp`,
    )
    expect(envImageTag('registry.local:5000/pao/base', ['cpp'])).toBe(
      'registry.local:5000/pao/base:latest-cpp',
    )
    expect(() => envImageTag('pao/base@sha256:abc', ['cpp'])).toThrow('digest')
    expect(normalizeEnvs(['cpp', 'nope', 'python'])).toEqual(['python', 'cpp'])
    expect(allEnvSets()).toHaveLength(7)
  })

  it('docker build 的參數：BASE_IMAGE、每個環境一個 WITH_*、記下基礎映像檔 id 的標籤、建置目錄', () => {
    const args = envImageBuildArgs({
      baseImage: BASE,
      baseImageId: 'sha256:base1',
      envs: ['postgres', 'python'],
      contextDir: '/repo/docker/company-env',
    })
    expect(args).toEqual([
      'build',
      '--progress=plain',
      '--tag',
      `${BASE}-python-postgres`,
      '--build-arg',
      `BASE_IMAGE=${BASE}`,
      '--build-arg',
      'WITH_PYTHON=1',
      '--build-arg',
      'WITH_POSTGRES=1',
      '--build-arg',
      'WITH_CPP=0',
      '--label',
      'pixel-ai-office.env-base-id=sha256:base1',
      '--label',
      'pixel-ai-office.envs=python,postgres',
      '/repo/docker/company-env',
    ])
    expect(() =>
      envImageBuildArgs({ baseImage: BASE, baseImageId: 'x', envs: [], contextDir: '.' }),
    ).toThrow()
  })
})

describe('映像檔變體：第一次用到才建', () => {
  let fake: FakeDocker
  let images: EnvImages
  let progress: string[]

  beforeEach(() => {
    fake = new FakeDocker()
    fake.imageIds.set(BASE, 'sha256:base1')
    progress = []
    let t = 0
    images = new EnvImages({
      bin: 'docker',
      baseImage: BASE,
      contextDir: '/repo/docker/company-env',
      run: fake.runner,
      now: () => (t += 42_000),
    })
  })

  it('還沒建：建一次、告訴使用者在做什麼；建好之後再用就不建了', async () => {
    expect(await images.state(['python'])).toBe('missing')
    const first = await images.ensure(['python'], (m) => progress.push(m))
    expect(first).toEqual({ image: `${BASE}-python`, built: true, seconds: 42, rebuilt: false })
    expect(fake.builds).toHaveLength(1)
    expect(fake.builds[0]).toContain('WITH_PYTHON=1')
    expect(fake.builds[0]).toContain('pixel-ai-office.env-base-id=sha256:base1')
    expect(progress[0]).toContain('開始建「基礎環境＋Python」的映像檔')
    expect(progress[0]).toContain('第一次用到這一組環境')
    expect(progress[1]).toContain('建好了（42 秒）')
    expect(await images.state(['python'])).toBe('built')
    const again = await images.ensure(['python'])
    expect(again).toMatchObject({ built: false })
    expect(fake.builds).toHaveLength(1)
  })

  it('只有基礎環境：不建任何東西，用基礎映像檔', async () => {
    expect(await images.ensure([])).toEqual({ image: BASE, built: false, seconds: 0 })
    expect(fake.builds).toHaveLength(0)
  })

  it('同一組同時被兩家公司要：只建一次', async () => {
    const [a, b] = await Promise.all([
      images.ensure(['python', 'postgres']),
      images.ensure(['postgres', 'python']),
    ])
    expect(a.image).toBe(`${BASE}-python-postgres`)
    expect(b).toBe(a)
    expect(fake.builds).toHaveLength(1)
  })

  it('基礎映像檔重建過（id 變了）：變體算過期，下次用到重建', async () => {
    await images.ensure(['cpp'])
    fake.imageIds.set(BASE, 'sha256:base2')
    expect(await images.state(['cpp'])).toBe('stale')
    const r = await images.ensure(['cpp'], (m) => progress.push(m))
    expect(r).toMatchObject({ built: true, rebuilt: true })
    expect(progress[0]).toContain('基礎映像檔重建過')
    expect(fake.builds).toHaveLength(2)
    expect(fake.builds[1]).toContain('pixel-ai-office.env-base-id=sha256:base2')
    const list = await images.list()
    expect(list.baseBuilt).toBe(true)
    expect(list.images.find((i) => i.image === `${BASE}-cpp`)?.state).toBe('built')
    expect(list.images.find((i) => i.image === `${BASE}-python`)?.state).toBe('missing')
  })

  it('建不起來：中文說明——哪一組、花多久、怎麼看完整訊息、docker 最後的訊息', async () => {
    fake.buildFails = true
    const err = await images.ensure(['postgres']).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EnvImageError)
    const msg = (err as Error).message
    expect(msg).toContain('「基礎環境＋PostgreSQL」的映像檔')
    expect(msg).toContain(`${BASE}-postgres`)
    expect(msg).toContain('建不起來（花了 42 秒）')
    expect(msg).toContain('npm run docker:build-envs -- postgres')
    expect(msg).toContain('Unable to locate package postgresql')
    expect(await images.state(['postgres'])).toBe('missing')
  })

  it('連基礎映像檔都沒有：說要先 npm run docker:build-image，不會去建變體', async () => {
    fake.images.clear()
    const err = await images.ensure(['python']).catch((e: unknown) => e)
    expect((err as Error).message).toContain('找不到基礎映像檔')
    expect((err as Error).message).toContain('npm run docker:build-image')
    expect(fake.builds).toHaveLength(0)
  })
})

const PROBE_BASE: EnvProbe = {
  at: '2026-11-21T03:00:00.000Z',
  image: BASE,
  tools: parseEnvProbe(new FakeDocker().probeOutput),
}
const probeWith = (extra: Record<string, string>): EnvProbe => ({
  ...PROBE_BASE,
  tools: { ...PROBE_BASE.tools, ...extra },
})

describe('給 agent 看的「這家公司的環境」', () => {
  it('基礎環境（有查過版本）：寫實際的版本；沒有 Python 專案的工具、沒有資料庫、沒有 cmake；不能裝系統套件', () => {
    const text = describeCompanyEnvironment({ envs: [], probe: PROBE_BASE })
    expect(text.startsWith(ENV_SECTION_TITLE)).toBe(true)
    expect(text).toContain('這家公司的容器是「基礎環境」')
    expect(text).toContain('實際查到的（2026-11-21）')
    expect(text).toContain('Node.js 24.22.3')
    expect(text).toContain('g++ 12.2.0、make 4.3、python3 3.11.2、jq 1.6')
    expect(text).toContain('node-gyp')
    const missing = text.split('\n').find((l) => l.startsWith('- **沒有**'))!
    expect(missing).toContain('Python 專案的工具（pip、venv、uv）')
    expect(missing).toContain('只是給 node-gyp 編譯用的')
    expect(missing).toContain('資料庫伺服器')
    expect(missing).toContain('cmake')
    expect(text).toContain('**不能安裝系統套件**')
    expect(text).not.toContain('PAO_PG_DATABASE')
    expect(text).not.toContain('虛擬環境')
  })

  it('python：pip／uv 的版本、一定要在虛擬環境裡裝；「沒有」裡不再有 Python', () => {
    const text = describeCompanyEnvironment({
      envs: ['python'],
      probe: probeWith({ pip: 'pip 23.0.1 from /usr/lib/python3 (python 3.11)', uv: 'uv 0.13.9' }),
    })
    expect(text).toContain('基礎環境＋Python')
    expect(text).toContain('python3 3.11.2、pip 23.0.1、uv 0.13.9')
    expect(text).toContain('python3 -m venv .venv')
    const missing = text.split('\n').find((l) => l.startsWith('- **沒有**'))!
    expect(missing).not.toContain('Python')
    expect(missing).toContain('資料庫伺服器')
  })

  it('postgres：連線資料、這次工作自己的資料庫名稱與網址、不要動別人的、連不上怎麼辦', () => {
    const db = pgRunDatabase('r-mwq1abc-9f3e1a')
    const text = describeCompanyEnvironment({
      envs: ['postgres'],
      probe: probeWith({ psql: 'psql (PostgreSQL) 15.20 (Debian 15.20-0+deb12u1)' }),
      runDatabase: db,
    })
    expect(text).toContain('psql 15.20')
    expect(text).toContain('`127.0.0.1:5432`')
    expect(text).toContain('**不用密碼**')
    expect(text).toContain('`PGHOST`、`PGPORT`、`PGUSER`')
    expect(text).toContain('`pao_r_mwq1abc_9f3e1a`')
    expect(text).toContain('postgresql://node@127.0.0.1:5432/pao_r_mwq1abc_9f3e1a')
    expect(text).toContain('createdb "$PAO_PG_DATABASE"')
    expect(text).toContain('不要動別人的資料庫')
    expect(text).toContain('pao-pg-ensure')
    expect(text.split('\n').find((l) => l.startsWith('- **沒有**'))!).not.toContain('資料庫伺服器')
  })

  it('cpp 與全部都選：cmake、ninja 的版本；三個環境的段落都在', () => {
    const cpp = describeCompanyEnvironment({
      envs: ['cpp'],
      probe: probeWith({ cmake: 'cmake version 3.25.1', ninja: '1.11.1' }),
    })
    expect(cpp).toContain('cmake 3.25.1、ninja 1.11.1')
    const all = describeCompanyEnvironment({ envs: ['cpp', 'python', 'postgres'], probe: null })
    expect(all).toContain('基礎環境＋Python＋PostgreSQL＋C/C++（CMake）')
    expect(all).toContain('平台還沒有在這個容器裡實際查過版本')
    for (const part of ['- Python 專案：', '- C/C++ 專案：', '- PostgreSQL（']) {
      expect(all).toContain(part)
    }
  })

  it('#103 之前建的舊容器（查到的結果沒有 python3、g++）：照實寫沒有，不會說有', () => {
    const text = describeCompanyEnvironment({
      envs: [],
      probe: {
        at: '2026-11-21T03:00:00.000Z',
        image: BASE,
        tools: { node: 'v24.12.0', npm: '11.6.2', git: 'git version 2.39.5' },
      },
    })
    expect(text).toContain('**沒有** g++、make、python3、jq')
    expect(text).toContain('Python（python3、pip、venv）')
    expect(text).not.toContain('node-gyp）可以直接裝')
  })

  it('沒開 Docker：說明這只是容器的說明、實際有什麼要自己確認', () => {
    expect(describeCompanyEnvironment({ envs: [], probe: null, inContainer: false })).toContain(
      '這個平台沒有開 Docker',
    )
  })
})

describe('PostgreSQL：每次工作自己的資料庫', () => {
  it('名稱：pao_<工作 id>（連字號換底線）；網址沒有密碼', () => {
    expect(pgRunDatabase('r-mwq1abc-9f3e1a')).toBe('pao_r_mwq1abc_9f3e1a')
    expect(pgRunDatabase('R--Weird.id!')).toBe('pao_r_weird_id')
    expect(pgRunDatabase('')).toBe('pao_run')
    expect(pgRunDatabase('x'.repeat(200)).length).toBeLessThanOrEqual(63)
    expect(pgDatabaseUrl('pao_r_a')).toBe('postgresql://node@127.0.0.1:5432/pao_r_a')
  })

  it('容器的環境變數：有 postgres 才有 PGHOST／PGPORT／PGUSER', () => {
    expect(containerEnvFor([])).toEqual({ PAO_ENVS: 'base' })
    expect(containerEnvFor(['postgres', 'python'])).toEqual({
      PAO_ENVS: 'python,postgres',
      PGHOST: '127.0.0.1',
      PGPORT: '5432',
      PGUSER: 'node',
    })
  })

  it('docker exec 帶 PAO_PG_DATABASE／PAO_DATABASE_URL；別的寫法（別的主機、帶密碼、別的資料庫）一律拒絕', () => {
    const job = {
      v: 1 as const,
      runId: 'r-abc-1',
      mode: 'fake' as const,
      prompt: 'x',
      cwd: '/workspace',
    }
    const database = { name: 'pao_r_abc_1', url: pgDatabaseUrl('pao_r_abc_1') }
    expect(runEnv(job, database)).toEqual({
      PAO_RUN_ID: 'r-abc-1',
      PAO_PG_DATABASE: 'pao_r_abc_1',
      PAO_DATABASE_URL: 'postgresql://node@127.0.0.1:5432/pao_r_abc_1',
    })
    const base = {
      containerName: 'pao-company-acme',
      runId: 'r-abc-1',
      runnerPath: '/opt/agent-runner/dist/main.js',
      workdir: '/workspace',
      passOauthToken: false,
    }
    const args = buildExecArgs({ ...base, env: runEnv(job, database) })
    expect(args).toContain('PAO_PG_DATABASE=pao_r_abc_1')
    expect(args).toContain('PAO_DATABASE_URL=postgresql://node@127.0.0.1:5432/pao_r_abc_1')
    for (const bad of [
      { PAO_PG_DATABASE: 'postgres' },
      { PAO_PG_DATABASE: 'pao_x; drop database y' },
      { PAO_DATABASE_URL: 'postgresql://node:secret@127.0.0.1:5432/pao_r_abc_1' },
      { PAO_DATABASE_URL: 'postgresql://node@db.example.com:5432/pao_r_abc_1' },
      { PAO_DATABASE_URL: 'postgresql://node@127.0.0.1:5432/postgres' },
      { DATABASE_URL: 'postgresql://node@127.0.0.1:5432/pao_r_abc_1' },
    ]) {
      expect(() => buildExecArgs({ ...base, env: bad }), JSON.stringify(bad)).toThrow(
        '工作的環境變數格式不對',
      )
    }
  })

  it('工作結束後的清理指令：只接受 pao_ 開頭的名稱', () => {
    expect(
      buildDropRunDatabaseArgs({
        containerName: 'pao-company-acme',
        database: { name: 'pao_r_abc_1' },
      }),
    ).toEqual(['exec', 'pao-company-acme', 'pao-pg-drop-run', 'pao_r_abc_1'])
    expect(() =>
      buildDropRunDatabaseArgs({ containerName: 'c', database: { name: 'postgres' } }),
    ).toThrow('資料庫名稱格式不對')
    expect(() => buildDropRunDatabaseArgs({ containerName: 'c' })).toThrow()
  })

  it('DockerExecLauncher：工作結束後先結束留下的程序、再刪這次工作的資料庫；沒有 postgres 的公司不會去刪', async () => {
    const calls: string[][] = []
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/opt/agent-runner/dist/main.js',
      workdir: '/workspace',
      auth: 'none',
      run: async (_c, args) => {
        calls.push([...args])
        return { code: 0, stdout: args.includes('pao-pg-drop-run') ? '2\n' : '0\n', stderr: '' }
      },
      spawnFn: (() => {
        const child = new EventEmitter() as unknown as Record<string, unknown>
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        return child
      }) as never,
    })
    const job = {
      v: 1 as const,
      runId: 'r-abc-1',
      mode: 'fake' as const,
      prompt: 'x',
      cwd: '/workspace',
    }
    const withDb = launcher.launch({
      job,
      companyId: 'acme',
      containerName: 'pao-company-acme',
      database: { name: 'pao_r_abc_1', url: pgDatabaseUrl('pao_r_abc_1') },
    })
    const r = await withDb.cleanup!()
    expect(calls.map((c) => c[2])).toEqual(['node', 'pao-pg-drop-run'])
    expect(calls[1]).toEqual(['exec', 'pao-company-acme', 'pao-pg-drop-run', 'pao_r_abc_1'])
    expect(r.note).toContain('刪掉這次工作留下的資料庫 2 個（pao_r_abc_1）')
    // 平台重新啟動後、重跑之前（沒有 handle）：同樣的清理
    calls.length = 0
    const again = await launcher.cleanupLeftovers({
      runId: 'r-abc-1',
      containerName: 'pao-company-acme',
      database: { name: 'pao_r_abc_1', url: pgDatabaseUrl('pao_r_abc_1') },
    })
    expect(calls[0]!.slice(0, 3)).toEqual(['exec', 'pao-company-acme', 'node'])
    expect(calls[0]!.at(-1)).toBe('r-abc-1')
    expect(calls[1]).toEqual(['exec', 'pao-company-acme', 'pao-pg-drop-run', 'pao_r_abc_1'])
    expect(again.note).toContain('PAO_RUN_ID=r-abc-1')
    calls.length = 0
    const noDb = launcher.launch({ job, companyId: 'acme', containerName: 'pao-company-acme' })
    await noDb.cleanup!()
    expect(calls.some((c) => c.includes('pao-pg-drop-run'))).toBe(false)
  })
})

describe('每次派工都附「這家公司的環境」', () => {
  it('withRunSections：環境在前、連接埠在後；重新排隊再啟動時換成新的，不會越疊越多', () => {
    const env1 = describeCompanyEnvironment({
      envs: ['postgres'],
      probe: null,
      runDatabase: 'pao_r_1',
    })
    const env2 = describeCompanyEnvironment({
      envs: ['postgres'],
      probe: null,
      runDatabase: 'pao_r_2',
    })
    const a = withRunSections('做這件事\n\n## 規則\n- 一', env1, { base: 20000, count: 20 })
    expect(a.indexOf(ENV_SECTION_TITLE)).toBeGreaterThan(a.indexOf('## 規則'))
    expect(a.indexOf(PORT_SECTION_TITLE)).toBeGreaterThan(a.indexOf(ENV_SECTION_TITLE))
    const b = withRunSections(a, env2, { base: 20040, count: 20 })
    expect(b.split(ENV_SECTION_TITLE)).toHaveLength(2)
    expect(b.split(PORT_SECTION_TITLE)).toHaveLength(2)
    expect(b).toContain('pao_r_2')
    expect(b).not.toContain('pao_r_1`')
    expect(b).toContain('20040')
    expect(b.startsWith('做這件事\n\n## 規則\n- 一\n\n## 這家公司的環境')).toBe(true)
  })

  let tmp: string
  let manager: AgentRunManager | null = null
  afterEach(async () => {
    await manager?.close()
    manager = null
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  async function start(
    envs: CompanyEnvId[] | null,
  ): Promise<{ run: AgentRun; launcher: FakeLauncher }> {
    tmp = await mkdtemp(join(tmpdir(), 'pao-env-run-'))
    const directory = new FakeDirectory()
    // 查到的版本跟選的環境一致（有 postgres 的容器查得到 psql）
    const probe = envs?.includes('postgres')
      ? probeWith({ psql: 'psql (PostgreSQL) 15.20' })
      : PROBE_BASE
    directory.add('acme', envs ? { environment: { envs, probe } } : {})
    const launcher = new FakeLauncher()
    manager = new AgentRunManager({
      directory,
      launcher,
      quota: new FakeQuotaProvider(),
      store: new RuntimeStore(tmp),
      bus: new EventBus(),
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 50,
        defaultMode: 'fake',
        auth: 'none',
        containerWorkspace: '/workspace',
        ports: { base: 20000, count: 20 },
      },
    })
    await manager.init({ startPolling: false })
    const run = await manager.startRun(
      { companyId: 'acme', departmentId: 'development', agentId: 'developer' },
      { prompt: '寫 API', mode: 'fake' },
    )
    await waitFor(() => {
      if (launcher.launched.length === 0) throw new Error('還沒啟動')
    })
    await flush()
    return { run, launcher }
  }

  it('有 postgres 的公司：工作內容有環境段落與這次工作的資料庫名稱；啟動時帶著資料庫（給環境變數與結束後清理用）', async () => {
    const { run, launcher } = await start(['postgres'])
    const spec = launcher.launched[0]!
    const db = pgRunDatabase(run.id)
    expect(spec.database).toEqual({ name: db, url: pgDatabaseUrl(db) })
    expect(spec.job.prompt).toContain(ENV_SECTION_TITLE)
    expect(spec.job.prompt).toContain(`\`${db}\``)
    expect(spec.job.prompt.indexOf(PORT_SECTION_TITLE)).toBeGreaterThan(
      spec.job.prompt.indexOf(ENV_SECTION_TITLE),
    )
  })

  it('只有基礎環境的公司：也有環境段落（寫沒有資料庫），啟動時不帶資料庫', async () => {
    const { launcher } = await start([])
    const spec = launcher.launched[0]!
    expect(spec.database).toBeUndefined()
    expect(spec.job.prompt).toContain('這家公司的容器是「基礎環境」')
    expect(spec.job.prompt).toContain('資料庫伺服器')
    expect(spec.job.prompt).not.toContain('PAO_PG_DATABASE')
  })
})

describe('基準那一步照環境決定跑什麼', () => {
  it('基礎環境不多寫；有 python／postgres／cpp 各多一條要跑的東西', () => {
    expect(baselineEnvLines([])).toEqual([])
    const py = baselineEnvLines(['python'])
    expect(py).toHaveLength(1)
    expect(py[0]).toContain('這家公司有 Python')
    expect(py[0]).toContain('python3 -m venv /tmp/baseline-venv')
    const pg = baselineEnvLines(['postgres'])
    expect(pg[0]).toContain('createdb "$PAO_PG_DATABASE"')
    expect(pg[0]).toContain('不要寫成 not-runnable')
    expect(pg[0]).toContain('不要改專案的設定檔')
    const all = baselineEnvLines(['cpp', 'postgres', 'python'])
    expect(all.map((l) => /^- \*\*這家公司有 (\S+?)\*\*/.exec(l)?.[1])).toEqual([
      'Python',
      'PostgreSQL',
      'CMake',
    ])
    expect(all[2]).toContain('ctest --test-dir /tmp/baseline-build')
  })
})

describe('公司：選環境、換環境（假的 docker）', () => {
  let tmp: string
  let fake: FakeDocker
  let store: CompanyStore
  let service: CompanyService
  let runs: Array<{ id: string; departmentId: string; agentId: string; status: AgentRun['status'] }>
  let n: number

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pao-env-'))
    fake = new FakeDocker()
    fake.imageIds.set(BASE, 'sha256:base1')
    store = new CompanyStore(tmp)
    runs = []
    n = 0
    const docker = new DockerManager(
      {
        enabled: true,
        bin: 'docker',
        image: BASE,
        namePrefix: 'pao',
        credentialsFile: null,
        containerHome: '/home/node',
        containerWorkspace: '/workspace',
        envContextDir: '/repo/docker/company-env',
      },
      fake.runner,
    )
    service = new CompanyService({
      store,
      docker,
      template: await loadCompanyConfigDir(TEMPLATE_DIR),
      templateDir: TEMPLATE_DIR,
      generateId: () => `c-test${(n += 1)}`,
      upgrade: { activity: { runs: () => runs, cases: () => [] } },
    })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  const createArgs = (id: string): string[] => fake.containers.get(`pao-company-${id}`)!.args
  const envArgs = (args: string[]): string[] =>
    args.flatMap((a, i) => (a === '--env' ? [args[i + 1]!] : []))

  it('開公司選 python＋postgres：先建變體、容器用變體的映像檔、帶 PG 的環境變數、啟動後確認資料庫有在跑、查到的版本記下來', async () => {
    fake.probeOutput += 'psql=psql (PostgreSQL) 15.20\npip=pip 23.0.1 from x\nuv=uv 0.13.9\n'
    const c = await service.create({ name: '甲', envs: ['postgres', 'python'] })
    expect(fake.builds).toHaveLength(1)
    const args = createArgs(c.id)
    expect(args.at(-1)).toBe(`${BASE}-python-postgres`)
    expect(envArgs(args)).toEqual([
      'PAO_ENVS=python,postgres',
      'PGHOST=127.0.0.1',
      'PGPORT=5432',
      'PGUSER=node',
    ])
    expect(fake.pgEnsures).toEqual([['exec', `pao-company-${c.id}`, 'pao-pg-ensure']])
    expect(c.container).toMatchObject({ state: 'running', lastError: null })
    expect(c.environment.envs).toEqual(['python', 'postgres'])
    expect(c.environment.image).toBe(`${BASE}-python-postgres`)
    expect(c.environment.probe?.tools).toMatchObject({
      psql: 'psql (PostgreSQL) 15.20',
      uv: 'uv 0.13.9',
    })
    expect(c.timeline.map((t) => t.type)).toEqual(['env.image-built'])
    expect(c.timeline[0]!.text).toContain('第一次用到「基礎環境＋Python＋PostgreSQL」')
    // 第二家公司用同一組：不重建
    await service.create({ name: '乙', envs: ['python', 'postgres'] })
    expect(fake.builds).toHaveLength(1)
  })

  it('不選環境：跟以前一樣用基礎映像檔、不建任何東西、不碰資料庫', async () => {
    const c = await service.create({ name: '甲' })
    expect(createArgs(c.id).at(-1)).toBe(BASE)
    expect(envArgs(createArgs(c.id))).toEqual(['PAO_ENVS=base'])
    expect(fake.builds).toHaveLength(0)
    expect(fake.pgEnsures).toHaveLength(0)
    expect(c.environment).toMatchObject({ envs: [], image: BASE, detected: null })
    expect(c.environment.probe?.tools.node).toBe('v24.22.3')
  })

  it('映像檔建不起來：409＋中文說明，公司沒有建立（沒有狀態檔、沒有容器）', async () => {
    fake.buildFails = true
    const err = await service.create({ name: '甲', envs: ['postgres'] }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ServiceError)
    expect((err as ServiceError).statusCode).toBe(409)
    expect((err as ServiceError).code).toBe('ENV_IMAGE_FAILED')
    expect((err as Error).message).toContain('建不起來')
    expect(await store.list()).toEqual([])
    expect(fake.containers.size).toBe(0)
  })

  it('資料庫沒有啟動：公司照樣開，原因記在容器的 lastError', async () => {
    fake.pgFails = true
    const c = await service.create({ name: '甲', envs: ['postgres'] })
    expect(c.container.state).toBe('running')
    expect(c.container.lastError).toContain('容器裡測試用的 PostgreSQL 沒有啟動')
  })

  it('不認得的環境：400', async () => {
    const err = await service.create({ name: '甲', envs: ['ruby'] }).catch((e: unknown) => e)
    expect((err as ServiceError).statusCode).toBe(400)
  })

  it('換環境：用新的映像檔重建容器，家目錄 volume 與工作區都留著；時間軸記一筆', async () => {
    const c = await service.create({ name: '甲' })
    const volume = `pao-company-${c.id}-home`
    await writeFile(join(store.workspaceDir(c.id), 'keep.txt'), '工作區的檔案')
    fake.calls = []
    const after = await service.changeEnvironment(c.id, { envs: ['cpp'] })
    expect(after.environment.envs).toEqual(['cpp'])
    expect(after.container.state).toBe('running')
    expect(createArgs(c.id).at(-1)).toBe(`${BASE}-cpp`)
    // 順序：建映像檔 → 刪容器 → 建容器 → 啟動；沒有刪 volume
    const order = fake.calls
      .map((a) => a[0])
      .filter((x) => ['build', 'rm', 'create', 'start'].includes(x!))
    expect(order).toEqual(['build', 'rm', 'create', 'start'])
    expect(fake.calls.some((a) => a[0] === 'volume' && a[1] === 'rm')).toBe(false)
    expect(fake.volumes.has(volume)).toBe(true)
    expect(createArgs(c.id).join(' ')).toContain(`source=${volume},target=/home/node`)
    expect(await readFile(join(store.workspaceDir(c.id), 'keep.txt'), 'utf8')).toBe('工作區的檔案')
    const saved = (await store.get(c.id))!
    expect(saved.timeline.map((t) => t.type)).toEqual(['env.image-built', 'env.changed'])
    expect(saved.timeline[1]!.text).toContain('環境從「基礎環境」換成「基礎環境＋C/C++（CMake）」')
  })

  it('有工作在排隊、執行中或暫停中：不能換（409），容器沒有被動到', async () => {
    const c = await service.create({ name: '甲' })
    for (const status of ['queued', 'running', 'paused'] as const) {
      runs = [{ id: 'r-1', departmentId: 'development', agentId: 'development-1', status }]
      fake.calls = []
      const err = await service
        .changeEnvironment(c.id, { envs: ['python'] })
        .catch((e: unknown) => e)
      expect((err as ServiceError).statusCode, status).toBe(409)
      expect((err as ServiceError).code).toBe('ENV_CHANGE_BLOCKED')
      expect((err as Error).message).toContain('還有 1 件工作')
      expect(fake.calls.some((a) => a[0] === 'rm' || a[0] === 'build')).toBe(false)
    }
    // 做完的工作不擋
    runs = [
      { id: 'r-1', departmentId: 'development', agentId: 'development-1', status: 'succeeded' },
    ]
    expect((await service.changeEnvironment(c.id, { envs: ['python'] })).environment.envs).toEqual([
      'python',
    ])
  })

  it('換環境時映像檔建不起來：什麼都沒動（原本的容器還在跑、環境沒變）', async () => {
    const c = await service.create({ name: '甲' })
    fake.buildFails = true
    await expect(service.changeEnvironment(c.id, { envs: ['postgres'] })).rejects.toThrow(
      '建不起來',
    )
    expect(fake.containers.get(`pao-company-${c.id}`)?.state).toBe('running')
    expect((await store.get(c.id))!.environment.envs).toEqual([])
  })

  it('暫停中的公司換環境：只刪容器，恢復時才照新的環境建', async () => {
    const c = await service.create({ name: '甲' })
    await service.act(c.id, 'pause')
    const changed = await service.changeEnvironment(c.id, { envs: ['python'] })
    expect(changed.container.state).toBe('missing')
    expect(fake.containers.has(`pao-company-${c.id}`)).toBe(false)
    const resumed = await service.act(c.id, 'resume')
    expect(resumed.container.state).toBe('running')
    expect(createArgs(c.id).at(-1)).toBe(`${BASE}-python`)
  })

  it('#103 之前的公司狀態檔（沒有 environment 欄位）：讀得進來，當成基礎環境、還沒查過；啟動平台時補查', async () => {
    const c = await service.create({ name: '甲' })
    const file = join(tmp, 'companies', c.id, 'company.json')
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete raw.environment
    await writeFile(file, JSON.stringify(raw))
    const old = (await store.get(c.id)) as CompanyRecord
    expect(old.environment).toEqual({ envs: [], image: null, probe: null, detected: null })
    expect(companyRecordSchema.safeParse(raw).success).toBe(true)
    // 舊容器沒有 python3、g++：補查之後照實記下來
    fake.probeOutput = 'node=v24.12.0\nnpm=11.6.2\ngit=git version 2.39.5\n'
    expect(await service.probeMissing()).toBe(1)
    const probed = (await store.get(c.id))!
    expect(Object.keys(probed.environment.probe!.tools)).toEqual(['node', 'npm', 'git'])
    expect(await service.probeMissing()).toBe(0)
  })

  it('GET /api/environments 用的資料：三個選用環境、七組映像檔各自建好了沒', async () => {
    await service.create({ name: '甲', envs: ['python'] })
    const e = await service.environments()
    expect(e).toMatchObject({ dockerEnabled: true, baseImage: BASE, baseBuilt: true })
    expect(e.options.map((o) => o.id)).toEqual(['python', 'postgres', 'cpp'])
    expect(e.images).toHaveLength(7)
    expect(e.images.filter((i) => i.state === 'built').map((i) => i.image)).toEqual([
      `${BASE}-python`,
    ])
  })
})

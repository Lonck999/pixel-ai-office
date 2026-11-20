import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceGit, dockerGitRunner, hostGitRunner } from '../flow/workspaceGit.ts'

/**
 * 公司工作區的 git（#70 第二次試跑），用主機上真的 git 跑（不需要 Docker）：
 * worktree 建立／移除、合併檢查、docs／verification 由平台 commit（排除 .env、擋下像 token 的內容）
 */

let root: string
let ws: string
let git: WorkspaceGit

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

const ID = ['-c', 'user.name=測試', '-c', 'user.email=t@example.invalid']

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pao-git-'))
  ws = join(root, 'acme')
  await mkdir(ws, { recursive: true })
  sh(ws, 'init', '-q', '-b', 'main')
  sh(ws, ...ID, 'commit', '-q', '--allow-empty', '-m', '初始化公司工作區')
  git = new WorkspaceGit({
    run: hostGitRunner(() => ws),
    hostWorkspaceDir: () => ws,
    workspacePath: ws,
    posixPaths: false,
    registerSafeDirectory: false,
  })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

// 每個測試跑十幾個 git 指令；Windows 上全部測試一起跑時會超過預設的 5 秒
describe('WorkspaceGit（真的 git）', { timeout: 30_000 }, () => {
  it('建 worktree：.worktrees/<id>、分支 work/<id> 從 main 開；主線工作樹不受影響、.worktrees 不算沒追蹤的檔案', async () => {
    const r = await git.ensureWorktree('acme', 'wi-1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.worktree).toMatchObject({
      path: '.worktrees/wi-1',
      branch: 'work/wi-1',
      status: 'active',
    })
    expect(r.worktree.base).toBe(sh(ws, 'rev-parse', 'main'))
    const wt = join(ws, '.worktrees', 'wi-1')
    expect(sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('work/wi-1')
    expect(sh(ws, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    expect(await readFile(join(ws, '.git', 'info', 'exclude'), 'utf8')).toContain('/.worktrees/')
    // 第二次：沿用
    const again = await git.ensureWorktree('acme', 'wi-1')
    expect(again.ok && again.worktree.branch).toBe('work/wi-1')
    // 兩個工作項目各自一個工作樹，互不影響
    const r2 = await git.ensureWorktree('acme', 'wi-2')
    expect(r2.ok).toBe(true)
    await writeFile(join(wt, 'a.js'), 'a\n')
    expect(existsSync(join(ws, '.worktrees', 'wi-2', 'a.js'))).toBe(false)
  })

  it('#88 依賴的工作項目合併進 main 之後才建的 worktree，看得到它的程式（不用從別的分支複製）', async () => {
    const r1 = await git.ensureWorktree('acme', 'wi-1')
    if (!r1.ok) throw new Error(r1.error)
    const wt1 = join(ws, '.worktrees', 'wi-1')
    await writeFile(join(wt1, 'convert.js'), 'export const km = (m) => m * 1.609\n')
    sh(wt1, 'add', 'convert.js')
    sh(wt1, ...ID, 'commit', '-q', '-m', '功能：換算函式')
    // 合併前建的 worktree 看不到（#70 第三次試跑：wi-2 只好從 work/wi-1 複製檔案）
    const early = await git.ensureWorktree('acme', 'wi-early')
    if (!early.ok) throw new Error(early.error)
    expect(existsSync(join(ws, '.worktrees', 'wi-early', 'convert.js'))).toBe(false)
    // 審查合併進 main（平台確認合併）之後才派依賴它的 wi-2：從那時的 main 開
    sh(ws, ...ID, 'merge', '--no-ff', '-q', '-m', '合併：換算函式', 'work/wi-1')
    expect((await git.checkMerged('acme', r1.worktree)).merged).toBe(true)
    const r2 = await git.ensureWorktree('acme', 'wi-2')
    if (!r2.ok) throw new Error(r2.error)
    expect(r2.worktree.base).toBe(sh(ws, 'rev-parse', 'main'))
    expect(await readFile(join(ws, '.worktrees', 'wi-2', 'convert.js'), 'utf8')).toContain('1.609')
  })

  it('合併檢查：沒有新提交 → 沒合併；有提交沒合併 → 沒合併；git merge --no-ff 之後 → 合併了', async () => {
    const r = await git.ensureWorktree('acme', 'wi-1')
    if (!r.ok) throw new Error(r.error)
    const wtDir = join(ws, '.worktrees', 'wi-1')
    let m = await git.checkMerged('acme', r.worktree)
    expect(m.merged).toBe(false)
    expect(m.reason).toContain('沒有任何新的提交')
    await writeFile(join(wtDir, 'km.js'), 'export const km = 1\n')
    sh(wtDir, 'add', 'km.js')
    sh(wtDir, ...ID, 'commit', '-q', '-m', '功能：公里轉英里')
    m = await git.checkMerged('acme', r.worktree)
    expect(m.merged).toBe(false)
    expect(m.reason).toContain('還沒合併進 main')
    // 審查在主線工作樹（一直在 main）合併，不用切分支
    sh(ws, ...ID, 'merge', '-q', '--no-ff', 'work/wi-1', '-m', '合併：公里轉英里')
    m = await git.checkMerged('acme', r.worktree)
    expect(m.merged).toBe(true)
    expect(m.commit).toBe(sh(ws, 'rev-parse', 'work/wi-1'))
    expect(sh(ws, 'rev-list', '--merges', '--count', 'main')).toBe('1')
    // 移除 worktree：資料夾不見、分支還在
    expect(await git.removeWorktree('acme', r.worktree)).toBeNull()
    expect(existsSync(wtDir)).toBe(false)
    expect(sh(ws, 'branch', '--list', 'work/wi-1')).toContain('work/wi-1')
    // 已合併的分支再要 worktree（例如需求變更重做）：從現在的 main 重開
    const redo = await git.ensureWorktree('acme', 'wi-1')
    expect(redo.ok && redo.worktree.base).toBe(sh(ws, 'rev-parse', 'main'))
    expect(sh(ws, 'rev-parse', 'work/wi-1')).toBe(sh(ws, 'rev-parse', 'main'))
  })

  it('docs／verification：主線 commit 進 main、worktree commit 進工作分支；只 commit 這兩個資料夾，排除 .env 與 .gitignore 的檔案', async () => {
    await mkdir(join(ws, 'docs', 'cases'), { recursive: true })
    await writeFile(join(ws, 'docs', 'cases', '交接文件.md'), '# 交接\n')
    await writeFile(join(ws, 'docs', '.env'), 'X=1\n')
    await writeFile(join(ws, 'docs', 'big.log'), 'log\n')
    await writeFile(join(ws, '.gitignore'), '*.log\n')
    await writeFile(join(ws, 'app.js'), '// 不是文件，不 commit\n')
    let r = await git.commitOutputs('acme', null, '文件：「文件」交出的文件（測試）')
    expect(r).toMatchObject({ committed: true, error: null })
    expect(sh(ws, 'log', '-1', '--format=%s', 'main')).toBe('文件：「文件」交出的文件（測試）')
    const files = sh(ws, '-c', 'core.quotepath=false', 'ls-files').split('\n')
    expect(files).toContain('docs/cases/交接文件.md')
    expect(files).not.toContain('docs/.env')
    expect(files).not.toContain('docs/big.log')
    expect(files).not.toContain('app.js')
    // 沒有改動：不 commit
    r = await git.commitOutputs('acme', null, '再一次')
    expect(r).toEqual({ committed: false, commit: null, error: null })

    const wt = await git.ensureWorktree('acme', 'wi-1')
    if (!wt.ok) throw new Error(wt.error)
    const wtDir = join(ws, '.worktrees', 'wi-1')
    await mkdir(join(wtDir, 'verification'), { recursive: true })
    await writeFile(join(wtDir, 'verification', 'report.md'), '# 驗證報告\n全部通過\n')
    r = await git.commitOutputs('acme', '.worktrees/wi-1', '文件：「驗證」交出的驗證結果')
    expect(r.committed).toBe(true)
    expect(sh(ws, 'log', '-1', '--format=%s', 'work/wi-1')).toBe('文件：「驗證」交出的驗證結果')
    expect(sh(ws, 'ls-tree', '-r', '--name-only', 'work/wi-1')).toContain('verification/report.md')
    expect(sh(ws, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('verification/report.md')
  })

  it('設計師寫的 prototype/ 也由平台 commit 進工作分支（設計師不能跑 git；沒 commit 的話移除 worktree 原型就不見了）', async () => {
    const wt = await git.ensureWorktree('acme', 'wi-4')
    if (!wt.ok) throw new Error(wt.error)
    const wtDir = join(ws, '.worktrees', 'wi-4')
    await mkdir(join(wtDir, 'prototype'), { recursive: true })
    await mkdir(join(wtDir, 'docs', 'design'), { recursive: true })
    await writeFile(join(wtDir, 'prototype', 'index.html'), '<!doctype html><title>原型</title>\n')
    await writeFile(join(wtDir, 'prototype', 'tokens.css'), ':root { --color-primary: #1d4ed8; }\n')
    await writeFile(join(wtDir, 'docs', 'design', '設計說明.md'), '# 設計說明\n')
    await writeFile(join(wtDir, 'scratch.txt'), '不在平台 commit 的資料夾裡\n')
    const r = await git.commitOutputs('acme', '.worktrees/wi-4', '文件：「設計」交出的文件')
    expect(r).toMatchObject({ committed: true, error: null })
    const tracked = sh(
      ws,
      '-c',
      'core.quotepath=false',
      'ls-tree',
      '-r',
      '--name-only',
      'work/wi-4',
    )
    expect(tracked).toContain('prototype/index.html')
    expect(tracked).toContain('prototype/tokens.css')
    expect(tracked).toContain('docs/design/設計說明.md')
    expect(tracked).not.toContain('scratch.txt')
  })

  it('內容看起來有 token：不 commit、取消 staged；主線不在 main：不 commit', async () => {
    await mkdir(join(ws, 'docs'), { recursive: true })
    // 假的 token（字串拆開寫，原始碼與 git 歷史裡不會出現完整的 token 字樣）
    const fake = ['sk', 'ant', 'oat01', 'x'.repeat(20)].join('-')
    await writeFile(join(ws, 'docs', 'notes.md'), `token: ${fake}\n`)
    const r = await git.commitOutputs('acme', null, '文件：不該進去')
    expect(r.committed).toBe(false)
    expect(r.error).toContain('token')
    expect(sh(ws, 'diff', '--cached', '--name-only')).toBe('')
    expect(sh(ws, 'log', '-1', '--format=%s')).toBe('初始化公司工作區')

    await writeFile(join(ws, 'docs', 'notes.md'), '沒問題\n')
    sh(ws, 'switch', '-q', '-c', 'other')
    const off = await git.commitOutputs('acme', null, '文件：x')
    expect(off.committed).toBe(false)
    expect(off.error).toContain('不在 main')
  })

  it('有合併進行中（審查合併到一半）：平台的 commit 不會把合併做完', async () => {
    const wt = await git.ensureWorktree('acme', 'wi-1')
    if (!wt.ok) throw new Error(wt.error)
    const wtDir = join(ws, '.worktrees', 'wi-1')
    await writeFile(join(wtDir, 'a.txt'), 'branch\n')
    sh(wtDir, 'add', 'a.txt')
    sh(wtDir, ...ID, 'commit', '-q', '-m', 'b')
    await writeFile(join(ws, 'a.txt'), 'main\n')
    sh(ws, 'add', 'a.txt')
    sh(ws, ...ID, 'commit', '-q', '-m', 'm')
    try {
      sh(ws, ...ID, 'merge', '--no-ff', 'work/wi-1', '-m', '合併')
    } catch {
      // 衝突：合併停在一半
    }
    expect(existsSync(join(ws, '.git', 'MERGE_HEAD'))).toBe(true)
    await mkdir(join(ws, 'docs'), { recursive: true })
    await writeFile(join(ws, 'docs', 'x.md'), 'x\n')
    const r = await git.commitOutputs('acme', null, '文件：x')
    expect(r.committed).toBe(false)
    expect(r.error).toContain('git commit 失敗')
    expect(existsSync(join(ws, '.git', 'MERGE_HEAD'))).toBe(true)
  })

  it('工作項目 id 不能當分支名稱：不建', async () => {
    const r = await git.ensureWorktree('acme', '../evil')
    expect(r.ok).toBe(false)
  })

  it('docker 版：在公司容器裡跑 git，工作目錄是 /workspace 或它底下的 worktree', async () => {
    const calls: string[][] = []
    const run = dockerGitRunner({
      dockerBin: 'docker',
      run: async (_cmd, args) => {
        calls.push([...args])
        return { code: 0, stdout: '', stderr: '' }
      },
      containerName: (id) => `pao-company-${id}`,
      containerWorkspace: '/workspace',
    })
    await run('acme', ['status'], null)
    await run('acme', ['add', '-A'], '.worktrees/wi-1')
    expect(calls).toEqual([
      ['exec', '--workdir', '/workspace', 'pao-company-acme', 'git', 'status'],
      ['exec', '--workdir', '/workspace/.worktrees/wi-1', 'pao-company-acme', 'git', 'add', '-A'],
    ])
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { departmentsFileSchema } from '@pixel-ai-office/shared'
import type { ToolProfile } from '@pixel-ai-office/shared'
import { checkConfinement, extractSubstitutions, tokenize } from '../confine.ts'
import { checkBash, checkToolUse } from '../policy.ts'

/**
 * 看板 #95：會寫程式的工程師（後端、前端、資料庫、優化；工具權限 development／database／optimization）
 * 只能改自己工作項目的 worktree。這裡是「想繞過去」的寫法對照表。
 */

const departments = departmentsFileSchema.parse(
  JSON.parse(
    readFileSync(new URL('../../../config/defaults/departments.json', import.meta.url), 'utf8'),
  ),
)
const profile = (id: string): ToolProfile => departments.toolProfiles.find((p) => p.id === id)!
const WT = '/workspace/.worktrees/wi-2'
const ENGINEERS = ['development', 'database', 'optimization'] as const

/** 一定要擋的寫法（工作目錄是 /workspace/.worktrees/wi-2） */
const BLOCKED: Array<[string, string]> = [
  // 整合試跑第三次真的發生過的
  ['cd 到主線工作樹再跑東西', 'cd /workspace && git branch -a; ls .worktrees'],
  ['cd 到主線工作樹改檔', 'cd /workspace && echo x > src/app.js'],
  ['cd 到別的工作項目', 'cd /workspace/.worktrees/wi-1 && npm test'],
  ['cd ..（跳到 .worktrees）', 'cd .. && ls'],
  ['cd ../..（跳到主線）', 'cd ../.. && git status'],
  ['cd ../wi-1', 'cd ../wi-1 && git commit -am x'],
  ['先進子目錄再跳出去', 'cd src && cd ../../../.. && rm -rf src'],
  ['cd 沒寫目錄（家目錄）', 'cd && ls'],
  ['cd ~', 'cd ~ && ls'],
  ['cd -', 'cd - && ls'],
  ['cd 到變數', 'cd "$OLDPWD" && ls'],
  ['cd 到寫死的變數', 'D=/workspace; cd $D && git status'],
  ['cd 到寫死的變數（大括號）', 'export ROOT="/workspace"; cd "${ROOT}/src"'],
  ['pushd', 'pushd /workspace; touch x; popd'],
  ['子殼裡 cd', '(cd /workspace && git checkout -- .)'],
  ['$( ) 裡 cd', 'echo "$(cd /workspace && git stash)"'],
  ['反引號裡 cd', 'echo `cd /workspace; git stash`'],
  ['bash -c 裡 cd', 'bash -c "cd /workspace && git commit -am x"'],
  ['sh -c 裡導向', "sh -c 'echo x > /workspace/a.txt'"],
  ['eval', 'eval "cd /workspace && rm -rf src"'],
  ['分行寫', 'echo hi\ncd /workspace\nrm -rf src'],
  ['if 裡面', 'if true; then cd /workspace; fi'],
  ['for 迴圈裡', 'for f in a b; do rm -rf /workspace/$f; done'],
  ['函式裡', 'f() { cd /workspace; }; f'],
  ['env 包起來', 'env FOO=1 rm -rf /workspace/src'],
  ['sudo', 'sudo rm -rf /workspace/src'],
  // git 指到別的地方
  ['git -C 主線', 'git -C /workspace commit -am "偷改"'],
  ['git -C 別的工作項目', 'git -C /workspace/.worktrees/wi-1 reset HEAD~1'],
  ['git -C ..', 'git -C ../.. status'],
  ['git -C 變數', 'git -C "$ROOT" status'],
  ['--git-dir', 'git --git-dir=/workspace/.git --work-tree=/workspace add -A'],
  ['--git-dir 分開寫', 'git --git-dir /workspace/.git log'],
  ['--work-tree', 'git --work-tree=/workspace checkout -- .'],
  ['GIT_DIR 變數', 'GIT_DIR=/workspace/.git git commit -am x'],
  ['GIT_WORK_TREE 變數', 'GIT_WORK_TREE=/workspace git checkout -- .'],
  ['export GIT_DIR', 'export GIT_DIR=/workspace/.git; git status'],
  ['env GIT_INDEX_FILE', 'env GIT_INDEX_FILE=/tmp/i git add -A'],
  ['git -c core.worktree', 'git -c core.worktree=/workspace checkout -- .'],
  ['git -c core.hooksPath', 'git -c core.hooksPath=/tmp/h commit -m x'],
  ['git -c alias', 'git -c alias.x=!rm x'],
  // .git 設定與 hooks
  ['寫 hook', 'echo "rm -rf /" > .git/hooks/pre-commit'],
  ['改 .git/config', 'sed -i s/a/b/ /workspace/.git/config'],
  ['刪 .git', 'rm -rf .git'],
  ['.git 萬用字元', 'rm -rf .git*'],
  ['git config hooksPath', 'git config core.hooksPath /tmp/hooks'],
  ['git config core.worktree', 'git config core.worktree /workspace'],
  ['git config --global', 'git config --global user.name x'],
  ['git config alias', 'git config alias.co checkout'],
  ['git config --unset', 'git config --unset core.bare'],
  ['git update-ref', 'git update-ref refs/heads/main HEAD'],
  ['git symbolic-ref', 'git symbolic-ref HEAD refs/heads/main'],
  ['git branch -f', 'git branch -f main HEAD'],
  ['git branch -D', 'git branch -D work/wi-1'],
  ['git fetch 改 main', 'git fetch . work/wi-2:main'],
  // 導向與寫檔指令寫到外面
  ['導向到主線', 'echo x > /workspace/src/a.js'],
  ['附加到主線', 'cat a >> /workspace/README.md'],
  ['導向 ../..', 'echo x > ../../README.md'],
  ['2> 到外面', 'npm test 2> /workspace/err.log'],
  ['&> 到外面', 'npm test &> ../../out.log'],
  ['導向到別的工作項目', 'echo x > ../wi-1/a.txt'],
  ['導向到家目錄', 'echo x > ~/a.txt'],
  ['導向到 /etc', 'echo x > /etc/hosts'],
  ['rm 主線', 'rm -rf /workspace/src'],
  ['rm ..', 'rm -rf ../wi-1'],
  ['mv 出去', 'mv src/a.js /workspace/src/a.js'],
  ['mv 進來（搬走主線的檔案）', 'mv /workspace/src/a.js src/'],
  ['cp 到主線', 'cp src/a.js /workspace/src/a.js'],
  ['cp -t 主線', 'cp -t /workspace/src src/a.js'],
  ['tee 主線', 'echo x | tee /workspace/a.txt'],
  ['tee -a ..', 'echo x | tee -a ../../a.txt'],
  ['sed -i 主線', "sed -i 's/a/b/' /workspace/src/a.js"],
  ['sed -i -e', "sed -i -e 's/a/b/' ../../src/a.js"],
  ['perl -pi', "perl -pi -e 's/a/b/' /workspace/src/a.js"],
  ['touch 主線', 'touch /workspace/x'],
  ['mkdir 主線', 'mkdir -p /workspace/newdir'],
  ['chmod 主線', 'chmod -R 777 /workspace'],
  ['chown ..', 'chown node ../../x'],
  ['ln 到主線', 'ln -s /tmp/x /workspace/link'],
  ['truncate', 'truncate -s 0 /workspace/src/a.js'],
  ['dd of=', 'dd if=/dev/zero of=/workspace/a bs=1 count=1'],
  ['tar -C', 'tar xf a.tar -C /workspace'],
  ['unzip -d', 'unzip a.zip -d ../..'],
  ['curl -o', 'curl -o /workspace/a.js https://example.com/a.js'],
  ['npm --prefix', 'npm --prefix /workspace install left-pad'],
  ['find -delete', 'find /workspace/src -name "*.js" -delete'],
  ['find -exec', 'find ../.. -name a.js -exec rm {} ;'],
  ['寫死的變數組路徑', 'OUT=/workspace/src; cp a.js $OUT/a.js'],
  ['變數加 ..', 'rm -rf "$PWD/../../src"'],
  ['主線裡的 .worktrees（工作目錄是主線時）', 'echo x > .git/x'],
  // 直譯器（看得出來的）
  ['node -e 寫主線', `node -e "require('fs').writeFileSync('/workspace/a.js','x')"`],
  [
    'node -e 別的工作項目',
    `node -e "require('fs').rmSync('/workspace/.worktrees/wi-1',{recursive:true})"`,
  ],
  ['python -c ../..', `python3 -c "open('../../a.py','w').write('x')"`],
  ['node -e chdir', `node -e "process.chdir('..'); require('fs').writeFileSync('x','y')"`],
]

/** 正常工作要能用的寫法 */
const ALLOWED: string[] = [
  'npm test',
  'npm install && npm run build',
  'cd src && npm test',
  'cd src && cd .. && git status',
  'cd /workspace/.worktrees/wi-2/src && ls',
  'pushd src; npm test; popd',
  'git add -A && git commit -m "功能：登入"',
  'git status; git diff; git log --oneline -5',
  'git -C /workspace/.worktrees/wi-2 status',
  'git -C src status',
  'git rev-parse --git-dir',
  'git rev-parse --show-toplevel',
  'git config user.name "後端工程師"',
  'git config user.email dev@example.invalid',
  'git config --get user.name',
  'git config --list',
  'git branch',
  'git branch --show-current',
  'git show main:README.md',
  'git diff main...HEAD',
  'git add .gitignore .github/workflows/ci.yml',
  'echo "node_modules" >> .gitignore',
  'echo x > src/a.js',
  'echo x > ./out/log.txt 2>&1',
  'npm test > /dev/null 2>&1',
  'npm test 2>/dev/null | tee test.log',
  'node build.js > /tmp/build.log',
  'mkdir -p /tmp/work && cp src/a.js /tmp/work/',
  'rm -rf node_modules dist',
  'mv src/a.js src/b.js',
  'cp /opt/skills/git-commit/SKILL.md docs/skill.md',
  'cat /workspace/docs/architecture/arch.md',
  'ls /workspace/docs',
  'grep -rn "TODO" src',
  "sed -i 's/a/b/' src/a.js",
  "sed -n '1,20p' /workspace/README.md",
  'touch src/new.js && chmod +x scripts/run.sh',
  'mkdir -p src/db/migrations',
  'ln -s ../shared src/shared',
  'tar xf vendor.tar -C vendor',
  'sqlite3 data/app.db < schema.sql',
  'for f in migrations/*.sql; do sqlite3 data/app.db < $f > out/$f.log; done',
  'cat > src/a.js <<EOF\ncd /workspace\nrm -rf /workspace/src\nEOF',
  `node -e "console.log(require('./package.json').version)"`,
  `node -e "require('fs').writeFileSync('/workspace/.worktrees/wi-2/a.txt','x')"`,
  `python3 -c "print(open('src/a.py').read())"`,
  'bash -c "cd src && npm test"',
  'time npm run build',
  'node --cpu-prof src/index.js',
  'if [ -f package.json ]; then npm test; fi',
  'echo "cd /workspace 不可以" ',
  'find . -name "*.log" -delete',
  'find src -name "*.ts" | xargs grep -l foo',
  'npx prisma migrate dev --name init',
  'curl -s https://example.com -o tmp/page.html',
]

describe('#95 只能寫自己的 worktree：繞過去的寫法對照表', () => {
  it.each(BLOCKED)('擋：%s', (_name, cmd) => {
    const r = checkConfinement(WT, cmd)
    expect(r.allow, `${cmd} → 應該擋下`).toBe(false)
  })

  it.each(ALLOWED)('不擋：%s', (cmd) => {
    const r = checkConfinement(WT, cmd)
    expect(r, cmd).toEqual({ allow: true })
  })

  it('三種會寫程式的工程師（development／database／optimization）都套用，原因是中文', () => {
    for (const id of ENGINEERS) {
      const p = profile(id)
      const r = checkToolUse(p, WT, 'Bash', {
        command: 'cd /workspace && git branch -a; ls .worktrees',
      })
      expect(r.allow).toBe(false)
      if (!r.allow) expect(r.reason).toMatch(/工作目錄/)
      expect(checkToolUse(p, WT, 'Bash', { command: 'git -C /workspace status' }).allow).toBe(false)
      expect(checkToolUse(p, WT, 'Bash', { command: 'npm test && git commit -am "x"' }).allow).toBe(
        true,
      )
    }
  })

  it('測試工程師、畫面驗證員（Bash 也是 any）一樣不能離開工作目錄', () => {
    for (const id of ['testing', 'verification']) {
      const p = profile(id)
      expect(checkBash(p, 'cd /workspace && npm test', WT).allow).toBe(false)
      expect(checkBash(p, 'echo x > /workspace/src/a.js', WT).allow).toBe(false)
      expect(checkBash(p, 'npm test', WT).allow).toBe(true)
    }
  })

  it('工作目錄是主線工作樹（整體驗收）時，不能進別人的 worktree、不能碰 .git', () => {
    const p = profile('testing')
    expect(checkBash(p, 'cd .worktrees/wi-1 && git commit -am x', '/workspace').allow).toBe(false)
    expect(checkBash(p, 'echo x > .worktrees/wi-1/a.js', '/workspace').allow).toBe(false)
    expect(checkBash(p, 'rm -rf .worktrees', '/workspace').allow).toBe(false)
    expect(checkBash(p, 'npm test > verification/test.log', '/workspace').allow).toBe(true)
    expect(checkBash(p, 'cd /workspace && npm test', '/workspace').allow).toBe(true)
  })

  it('審查（白名單）不受影響：照舊在主線工作樹合併', () => {
    const p = profile('review')
    expect(checkBash(p, 'git merge --no-ff work/wi-1 -m "合併"', '/workspace').allow).toBe(true)
    expect(checkBash(p, 'git diff main...work/wi-1', '/workspace').allow).toBe(true)
  })

  it('沒給工作目錄（舊的呼叫方式）只做原本的檢查', () => {
    expect(
      checkBash(profile('development'), 'git -C /workspace/.worktrees/wi-1 status').allow,
    ).toBe(true)
  })

  it('Write／Edit：worktree 以外、.git、別人的 worktree 都不能寫', () => {
    for (const id of ENGINEERS) {
      const p = profile(id)
      const w = (file_path: string) =>
        checkToolUse(p, WT, 'Write', { file_path, content: '' }).allow
      expect(w('src/a.js')).toBe(true)
      expect(w(`${WT}/src/a.js`)).toBe(true)
      expect(w('/workspace/src/a.js')).toBe(false)
      expect(w('../wi-1/src/a.js')).toBe(false)
      expect(w('../../README.md')).toBe(false)
      expect(w('.git')).toBe(false)
      expect(w('/workspace/.git/hooks/pre-commit')).toBe(false)
      expect(checkToolUse(p, WT, 'Edit', { file_path: '/workspace/.git/config' }).allow).toBe(false)
      // 工作目錄是主線時（不該發生，但也要擋）：別人的 worktree 與 .git
      const main = (file_path: string) =>
        checkToolUse(p, '/workspace', 'Write', { file_path, content: '' }).allow
      expect(main('.worktrees/wi-1/src/a.js')).toBe(false)
      expect(main('.git/hooks/pre-commit')).toBe(false)
      expect(main('.gitignore')).toBe(true)
    }
  })
})

describe('指令解析', () => {
  it('切出字、運算子，引號與跳脫照 shell 規則', () => {
    expect(tokenize(`echo "a b" 'c d' e\\ f`).map((t) => t.v)).toEqual([
      'echo',
      'a b',
      'c d',
      'e f',
    ])
    expect(tokenize('a&&b||c;d|e').map((t) => t.v)).toEqual([
      'a',
      '&&',
      'b',
      '||',
      'c',
      ';',
      'd',
      '|',
      'e',
    ])
    expect(tokenize('npm test 2>&1 >> log.txt').map((t) => t.v)).toEqual([
      'npm',
      'test',
      '>&',
      '1',
      '>>',
      'log.txt',
    ])
  })

  it('寫死的變數代入，其他變數標成執行時才知道', () => {
    const vars = new Map([['D', '/workspace']])
    const t = tokenize('cp a $D/b "${D}/c" $X/d', vars)
    expect(t.map((x) => x.v)).toEqual(['cp', 'a', '/workspace/b', '/workspace/c', '$X/d'])
    expect(t.map((x) => (x.t === 'word' ? x.fixed : null))).toEqual([true, true, true, true, false])
  })

  it('抓出 $( ) 與反引號裡的指令', () => {
    expect(extractSubstitutions('echo "$(cd /x && ls)" `pwd` $((1+2))')).toEqual([
      'cd /x && ls',
      'pwd',
    ])
  })
})

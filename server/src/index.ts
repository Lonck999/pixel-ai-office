import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentRunManager } from './agents/agentRunManager.ts'
import { StoreCompanyDirectory } from './agents/companyDirectory.ts'
import { EventBus } from './agents/eventBus.ts'
import { ClaudeEventsQuotaProvider, FakeQuotaProvider, claudeQuotaFile } from './agents/quota.ts'
import type { QuotaProvider } from './agents/quota.ts'
import { DockerExecLauncher, LocalLauncher, RUN_PORT_COUNT } from './agents/runnerLauncher.ts'
import type { RunnerLauncher } from './agents/runnerLauncher.ts'
import { RuntimeStore } from './agents/runtimeStore.ts'
import { buildApp } from './app.ts'
import { CompanyService } from './companies/companyService.ts'
import { CompanyStore } from './companies/companyStore.ts'
import { REPO_ROOT, loadServerConfig } from './config.ts'
import { loadCompanyConfigDir } from './configLoader.ts'
import { execFileRunner } from './docker/commandRunner.ts'
import { checkImageFreshness, describeImageFreshness } from './docker/imageFreshness.ts'
import { DockerManager } from './docker/dockerManager.ts'
import { CaseExportService } from './exports/caseExport.ts'
import { ProjectSourceService } from './github/projectSource.ts'
import { CaseStore } from './flow/caseStore.ts'
import { StoreFlowDirectory } from './flow/flowDirectory.ts'
import { FlowEngine } from './flow/flowEngine.ts'
import { WorkspaceGit, dockerGitRunner, hostGitRunner } from './flow/workspaceGit.ts'
import { attachLibrary, createLibrary } from './library/index.ts'
import { NightModeController } from './nightMode/controller.ts'
import { CriticalAlertMonitor } from './nightMode/criticalAlerts.ts'
import { DevClock } from './nightMode/routes.ts'
import { TelegramBot } from './telegram/bot.ts'
import { TEST_FAULT_MARK, TestFaults, testFaultsStateFile } from './testFaults.ts'

async function main(): Promise<void> {
  const config = loadServerConfig()
  const templateDir = join(config.configDir, config.templateName)
  // 啟動時就驗證範本，設定錯了直接停下來並列出中文錯誤
  const template = await loadCompanyConfigDir(templateDir)

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'server', 'package.json'), 'utf8')) as {
    version: string
  }
  // 開發用時鐘（PAO_DEV_CLOCK=true，只在開發環境）：模擬夜間用；平常就是真的時間
  const devClock = config.nightMode.devClock ? new DevClock() : null
  const now: () => Date = devClock ? () => devClock.now() : () => new Date()
  const docker = new DockerManager(config.docker, execFileRunner, (level, message) =>
    console.log(`[${level}] ${message}`),
  )
  const store = new CompanyStore(config.dataDir, (msg) => console.warn(`[警告] ${msg}`))
  // agent 執行層（#63）
  const agentCfg = config.agents
  const useDocker =
    agentCfg.launcher === 'docker' || (agentCfg.launcher === 'auto' && config.docker.enabled)
  const launcher: RunnerLauncher = useDocker
    ? new DockerExecLauncher({
        dockerBin: config.docker.bin,
        runnerPath: agentCfg.containerRunnerPath,
        workdir: config.docker.containerWorkspace,
        auth: agentCfg.auth,
        run: execFileRunner,
      })
    : new LocalLauncher({ runnerPath: agentCfg.localRunnerPath })
  const bus = new EventBus()
  const runtime = new RuntimeStore(config.dataDir, (msg) => console.warn(`[警告] ${msg}`))
  // 技能庫、研究索引、文件、平台設定（#69）：要在流程引擎之前建立
  const library = createLibrary({
    dataDir: config.dataDir,
    bus,
    workspaceDirOf: (id) => store.workspaceDir(id),
    mountTarget: config.docker.skills?.target ?? '/opt/skills',
    initialSettings: {
      logRetentionDays: config.library.logRetentionDays,
      billingMode: config.library.billingMode,
    },
    onWarn: (msg) => console.warn(`[警告] ${msg}`),
  })
  await library.init()
  let logAgent: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void = (
    level,
    message,
  ) => console.log(`[${level}] ${message}`)
  // 額度來源（PAO_QUOTA_PROVIDER；auto = claude 模式用真的 claude-events、fake 模式用假額度）
  let quota: QuotaProvider
  if (agentCfg.quotaProvider === 'claude-events') {
    const real = new ClaudeEventsQuotaProvider({
      file: claudeQuotaFile(config.dataDir),
      now,
      onWarn: (msg) => console.warn(`[警告] ${msg}`),
    })
    await real.load()
    quota = real
  } else {
    quota = new FakeQuotaProvider(
      {
        fiveHour: agentCfg.fakeQuotaFiveHour,
        weekly: agentCfg.fakeQuotaWeekly,
      },
      now,
    )
  }
  // 測試用：故意製造狀況（docs/22）。只有 PAO_TEST_FAULTS 這個環境變數可以開；沒設就是 null，什麼都不做
  const faults = TestFaults.fromEnvValue(config.testFaults, {
    stateFile: testFaultsStateFile(config.dataDir),
    now,
    log: (level, message) => logAgent(level, message),
  })
  if (faults) {
    console.warn(
      `[警告] ${'!'.repeat(20)} ${TEST_FAULT_MARK}PAO_TEST_FAULTS 開著：平台會故意製造狀況（合併衝突、強制退件、整體驗收不過、5 小時額度用完）。這是測試環境才能用的設定，結果不能當成真的。${faults.describe()} ${'!'.repeat(20)}`,
    )
  }
  // 夜間自動模式（docs/12）：manager 與夜間模式互相用到，先宣告
  let night: NightModeController | null = null
  // 重大失敗通知（docs/12）：manager 回報失敗、夜間模式判斷白天／夜間、CompanyService 暫停公司、Telegram 送出
  let alerts: CriticalAlertMonitor | null = null
  const manager = new AgentRunManager({
    directory: new StoreCompanyDirectory(store, (id) => docker.containerName(id), {
      maxTurns: agentCfg.claudeMaxTurns,
      model: agentCfg.claudeModel,
    }),
    launcher,
    quota,
    store: runtime,
    bus,
    settings: {
      maxConcurrent: agentCfg.maxConcurrent,
      quotaPausePercent: agentCfg.quotaPausePercent,
      quotaWeeklyPausePercent: agentCfg.quotaWeeklyPausePercent,
      quotaPollMs: agentCfg.quotaPollMs,
      cancelGraceMs: agentCfg.cancelGraceMs,
      ports: { base: agentCfg.runPortBase, count: RUN_PORT_COUNT },
      defaultMode: agentCfg.defaultMode,
      auth: agentCfg.auth,
      containerWorkspace: config.docker.containerWorkspace,
      // 暫停原因裡的重置時間用夜間模式的時區（晨報會引用暫停原因）
      timeZone: config.nightMode.timeZone,
    },
    log: (level, message, data) => logAgent(level, message, data),
    now,
    nightRules: () => night?.nightRulesActive() ?? false,
    faults,
    failures: {
      runFailed: (run, info) => alerts?.runFailed(run, info),
      runSucceeded: (run) => alerts?.runSucceeded(run),
      persistFailed: (what, err) => alerts?.persistFailed(what, err),
    },
  })
  // 接手現有專案（#100，docs/18）：匯入與推回都在主機上做（主機已經登入的 git／gh）；
  // 工作區那一邊的 git 跟流程引擎一樣：公司容器裡，或沒有 Docker 而且 PAO_WORKSPACE_GIT=host 時在主機上
  const hostGitMode = !useDocker && config.flow.workspaceGit === 'host'
  const projectSource = new ProjectSourceService({
    settings: config.github,
    dataDir: config.dataDir,
    workspaceGit: useDocker
      ? dockerGitRunner({
          dockerBin: config.docker.bin,
          run: execFileRunner,
          containerName: (id) => docker.containerName(id),
          containerWorkspace: config.docker.containerWorkspace,
        })
      : hostGitMode
        ? hostGitRunner((id) => store.workspaceDir(id))
        : null,
    hostWorkspaceDir: (id) => store.workspaceDir(id),
    hostGitMode,
    companies: store,
    now,
    log: (level, message, data) => logAgent(level, message, data),
  })
  const service = new CompanyService({
    store,
    docker,
    template,
    templateDir,
    projectSource,
    // 公司改了就推 company.updated／company.archived（大樓總覽與辦公室畫面即時更新）
    bus,
    hooks: {
      beforePause: (id) => manager.pauseCompany(id),
      afterResume: (id) => manager.resumeCompany(id),
      beforeArchive: (id) => manager.archiveCompany(id),
      afterPriorityChange: () => manager.companiesChanged(),
    },
    // 一鍵升級部門分工（#89）：以前的預設版本在 config/history；換了設定就丟掉快取的部門與流程
    upgrade: {
      historyDir: join(config.configDir, 'history'),
      afterConfigChange: async (id) => {
        flowDirectory.invalidate(id)
        await manager.companyConfigChanged(id)
      },
    },
  })
  // 流程引擎（#64）
  const hostGit = !useDocker && config.flow.workspaceGit === 'host'
  const flowDirectory = new StoreFlowDirectory(store)
  const engine = new FlowEngine({
    manager,
    bus,
    directory: flowDirectory,
    store: new CaseStore(config.dataDir, (msg) => console.warn(`[警告] ${msg}`)),
    settings: {
      maxRejects: config.flow.maxRejects,
      stuckMinutes: config.flow.stuckMinutes,
      reminderHours: config.flow.reminderHours,
      tickMs: config.flow.tickMs,
      optimizeCaseMaxItems: config.flow.optimizeCaseMaxItems,
      mode: agentCfg.defaultMode,
      // #95：git 在主機上跑的假模式，假 agent 真的寫檔、commit、合併
      fakeGitActions: hostGit && agentCfg.defaultMode === 'fake',
    },
    log: (level, message, data) => logAgent(level, message, data),
    now,
    skills: library.skills,
    research: library.research,
    documents: library.documents,
    faults,
    // 公司工作區的 git（#70 第二次試跑）：工作項目的 worktree、docs／verification 進版控、確認審查真的合併。
    // 只在公司容器裡跑（worktree 的路徑記錄是容器裡的 /workspace/...）
    ...(useDocker
      ? {
          git: new WorkspaceGit({
            run: dockerGitRunner({
              dockerBin: config.docker.bin,
              run: execFileRunner,
              containerName: (id) => docker.containerName(id),
              containerWorkspace: config.docker.containerWorkspace,
            }),
            hostWorkspaceDir: (id) => store.workspaceDir(id),
            workspacePath: config.docker.containerWorkspace,
            posixPaths: true,
            registerSafeDirectory: true,
          }),
        }
      : hostGit
        ? {
            // 沒有 Docker：git 直接在主機上的公司工作區跑（PAO_WORKSPACE_GIT=host，假模式端到端用）
            git: new WorkspaceGit({
              run: hostGitRunner((id) => store.workspaceDir(id)),
              hostWorkspaceDir: (id) => store.workspaceDir(id),
              workspacePath: '.',
              posixPaths: true,
              registerSafeDirectory: false,
              initRepoIfMissing: true,
            }),
          }
        : {}),
  })
  // 成品匯出（#93，docs/14）：把工作區 main 打包成 zip＋git bundle 存到主機的 exports/；案件結案時自動做一份。
  // git 在公司容器裡跑；沒開 Docker（本機 launcher，fake 模式）就在主機上跑，工作區還不是倉庫時先初始化
  const caseExports = new CaseExportService({
    dataDir: config.dataDir,
    run: useDocker
      ? dockerGitRunner({
          dockerBin: config.docker.bin,
          run: execFileRunner,
          containerName: (id) => docker.containerName(id),
          containerWorkspace: config.docker.containerWorkspace,
        })
      : hostGitRunner((id) => store.workspaceDir(id)),
    hostWorkspaceDir: (id) => store.workspaceDir(id),
    getCase: (id) => engine.getCase(id),
    initRepoIfMissing: !useDocker,
    now,
    log: (level, message, data) => logAgent(level, message, data),
  })
  const detachExports = caseExports.attach(bus)
  // 推回 GitHub 要讀案件、把 PR 記在案件上（流程引擎比公司服務晚建，這裡才接上）
  projectSource.attachCases({
    getCase: (id) => engine.getCase(id),
    recordPullRequest: (id, pr, message) => engine.recordPullRequest(id, pr, message),
    noteCase: (id, type, message) => engine.noteExternal(id, type, message),
  })
  // 判斷能不能升級部門分工（#89）：這家公司排隊／執行中／暫停中的工作與案件
  service.setUpgradeActivity({
    runs: (id) => manager.listRuns({ companyId: id }),
    cases: (id) => engine.allCases().filter((c) => c.companyId === id),
  })
  // 用量（聽事件）與工作紀錄：要在 agent 執行層 init 之前接上，重新排隊的工作用量才不會漏
  const companyNames = new Map<string, string>()
  const refreshNames = async () => {
    for (const c of await store.list()) companyNames.set(c.id, c.name)
  }
  await refreshNames()
  setInterval(() => void refreshNames().catch(() => undefined), 10_000).unref()
  const attached = attachLibrary(library, {
    dataDir: config.dataDir,
    bus,
    engine,
    manager,
    runtime,
    companyName: (id) => companyNames.get(id) ?? null,
    timeZone: config.library.timeZone,
    onWarn: (msg) => console.warn(`[警告] ${msg}`),
  })
  await attached.usage.init()
  // Telegram 機器人（#68）：沒設 PAO_TELEGRAM_ENABLED=true 就完全不建立、不連 Telegram
  const tg = config.telegram
  const telegram =
    tg.enabled && tg.token && tg.chatId !== null
      ? new TelegramBot({
          settings: { ...tg, token: tg.token, chatId: tg.chatId },
          dataDir: config.dataDir,
          engine,
          directory: flowDirectory,
          bus,
          log: (level, message, data) => logAgent(level, message, data),
          now,
          // 夜間：問題與確認先不送，09:00 晨報後補送
          deferOutgoing: () => night?.deferNotifications() ?? false,
        })
      : null
  night = new NightModeController({
    settings: config.nightMode,
    pauseAtPercent: agentCfg.quotaPausePercent,
    manager,
    bus,
    dataDir: config.dataDir,
    flow: engine,
    sender: () => telegram,
    companyName: (id) => companyNames.get(id) ?? null,
    webBaseUrl: tg.webBaseUrl,
    now,
    log: (level, message, data) => logAgent(level, message, data),
    criticalAlertsMode: config.nightMode.criticalAlerts ?? 'on',
    onPersistError: (what, err) => alerts?.persistFailed(what, err),
  })
  const nightCtl = night
  alerts = new CriticalAlertMonitor({
    settings: { mode: config.nightMode.criticalAlerts ?? 'on' },
    bus,
    isNight: () => nightCtl.isNightNow(),
    sender: () => telegram,
    pauseCompany: async (id) => {
      const rec = await store.get(id).catch(() => null)
      if (rec && rec.status !== 'active') return 'already'
      try {
        await service.act(id, 'pause')
        return 'paused'
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    },
    companyName: (id) => companyNames.get(id) ?? null,
    timeZone: config.nightMode.timeZone,
    webBaseUrl: tg.webBaseUrl,
    now,
    log: (level, message, data) => logAgent(level, message, data),
  })
  const app = buildApp({
    service,
    version: pkg.version,
    dockerEnabled: docker.enabled,
    logger: { level: config.logLevel },
    agents: { manager, bus, devRoutes: agentCfg.devRoutes },
    flow: { engine, devRoutes: agentCfg.devRoutes },
    library: {
      engine,
      skills: library.skills,
      skillsMounted: config.docker.skills !== null && config.docker.skills !== undefined,
      research: library.research,
      documents: library.documents,
      records: attached.records,
      usage: attached.usage,
      settings: library.settings,
    },
    telegram: { status: () => (telegram ? telegram.status() : { enabled: false }) },
    exports: { exports: caseExports },
    github: { source: projectSource },
    nightMode: {
      night: nightCtl,
      devClock,
      afterClockChange: async () => {
        await manager.checkQuota()
      },
    },
  })
  logAgent = (level, message, data) => app.log[level](data ?? {}, message)
  await manager.init()
  // 流程引擎要在 agent 執行層之後啟動：重新啟動時接續上次的案件
  await engine.init()
  attached.records.startRetention()
  // 機器人在流程引擎之後啟動：補送機器人沒開時開出來的問題與確認（夜間先不送）
  if (telegram) await telegram.start()
  // 夜間自動模式：重開時接續排好的自動恢復；夜間已經過了就補送晨報
  await nightCtl.init()

  app.log.info(
    {
      dataDir: config.dataDir,
      templateDir,
      docker: config.docker.enabled,
      image: config.docker.image,
      agentLauncher: launcher.kind,
      agentMode: agentCfg.defaultMode,
      // 只記錄登入「方式」，不記錄任何權杖或憑證內容
      claudeAuth: agentCfg.auth,
      maxConcurrentAgents: agentCfg.maxConcurrent,
      quotaPausePercent: agentCfg.quotaPausePercent,
      quotaWeeklyPausePercent: agentCfg.quotaWeeklyPausePercent,
      quotaProvider: `${agentCfg.quotaProvider}（設定 ${agentCfg.quotaProviderSetting}）`,
      flow: config.flow,
      // 只記錄允許哪些 owner 與上限；主機的 git／gh 憑證平台不讀、不記錄
      github: {
        enabled: config.github.allowedOwners.length > 0,
        allowedOwners: config.github.allowedOwners,
        maxFiles: config.github.maxFiles,
        maxSizeMb: config.github.maxSizeMb,
      },
      skillsMount: config.docker.skills
        ? { source: config.docker.skills.dir, target: config.docker.skills.target, readonly: true }
        : null,
      library: config.library,
      nightMode: config.nightMode,
      testFaults: faults ? `開著（${faults.describe()}）` : '關閉',
      // 只記錄有沒有開、允許幾個人；token 絕不記錄
      telegram: {
        enabled: tg.enabled,
        apiBase: tg.apiBase,
        allowedUsers: tg.allowedUserIds.length,
        webBaseUrl: tg.webBaseUrl,
      },
    },
    '設定載入完成',
  )
  if (faults) {
    app.log.warn(
      `${TEST_FAULT_MARK}PAO_TEST_FAULTS 開著：這次啟動平台會故意製造狀況，結果不能當成真的。${faults.describe()}`,
    )
  }
  if (docker.enabled && !(await docker.isAvailable())) {
    app.log.warn(
      '連不到 Docker（Docker Desktop 有開嗎？）；開公司時容器會標成 error，開好 Docker 後按「恢復」重試',
    )
  } else if (docker.enabled) {
    // 映像檔比程式舊（改了 agent-runner 或 shared 卻沒重建）：只警告，不擋啟動
    const note = describeImageFreshness(
      await checkImageFreshness({
        bin: config.docker.bin,
        image: config.docker.image,
        root: REPO_ROOT,
        run: execFileRunner,
      }),
      config.docker.image,
    )
    if (note) app.log[note.level](note.message)
  }

  const shutdown = async (signal: string) => {
    app.log.info(`收到 ${signal}，關閉伺服器`)
    await nightCtl.close()
    await telegram?.stop()
    await engine.close()
    detachExports()
    await caseExports.idle()
    await manager.close()
    attached.records.stop()
    await library.flush()
    await attached.usage.flush()
    await app.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  await app.listen({ host: config.host, port: config.port })
  // #103：容器在跑、但還沒查過版本的公司（之前開的公司）補查一次，「這家公司的環境」才會寫容器裡真的有的東西
  void service
    .probeMissing()
    .then((n) => {
      if (n > 0) console.log(`[info] 補查了 ${n} 家公司容器裡的環境`)
    })
    .catch((err: unknown) => console.warn(`[警告] 查公司容器的環境失敗：${String(err)}`))
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})

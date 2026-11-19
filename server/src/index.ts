import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentRunManager } from './agents/agentRunManager.ts'
import { StoreCompanyDirectory } from './agents/companyDirectory.ts'
import { EventBus } from './agents/eventBus.ts'
import { FakeQuotaProvider } from './agents/quota.ts'
import { DockerExecLauncher, LocalLauncher } from './agents/runnerLauncher.ts'
import type { RunnerLauncher } from './agents/runnerLauncher.ts'
import { RuntimeStore } from './agents/runtimeStore.ts'
import { buildApp } from './app.ts'
import { CompanyService } from './companies/companyService.ts'
import { CompanyStore } from './companies/companyStore.ts'
import { REPO_ROOT, loadServerConfig } from './config.ts'
import { loadCompanyConfigDir } from './configLoader.ts'
import { execFileRunner } from './docker/commandRunner.ts'
import { DockerManager } from './docker/dockerManager.ts'
import { CaseStore } from './flow/caseStore.ts'
import { StoreFlowDirectory } from './flow/flowDirectory.ts'
import { FlowEngine } from './flow/flowEngine.ts'
import { TelegramBot } from './telegram/bot.ts'

async function main(): Promise<void> {
  const config = loadServerConfig()
  const templateDir = join(config.configDir, config.templateName)
  // 啟動時就驗證範本，設定錯了直接停下來並列出中文錯誤
  const template = await loadCompanyConfigDir(templateDir)

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'server', 'package.json'), 'utf8')) as {
    version: string
  }
  const docker = new DockerManager(config.docker, execFileRunner)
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
  let logAgent: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void = (
    level,
    message,
  ) => console.log(`[${level}] ${message}`)
  const manager = new AgentRunManager({
    directory: new StoreCompanyDirectory(store, (id) => docker.containerName(id)),
    launcher,
    quota: new FakeQuotaProvider({
      fiveHour: agentCfg.fakeQuotaFiveHour,
      weekly: agentCfg.fakeQuotaWeekly,
    }),
    store: new RuntimeStore(config.dataDir, (msg) => console.warn(`[警告] ${msg}`)),
    bus,
    settings: {
      maxConcurrent: agentCfg.maxConcurrent,
      quotaPausePercent: agentCfg.quotaPausePercent,
      quotaPollMs: agentCfg.quotaPollMs,
      cancelGraceMs: agentCfg.cancelGraceMs,
      defaultMode: agentCfg.defaultMode,
      auth: agentCfg.auth,
      containerWorkspace: config.docker.containerWorkspace,
    },
    log: (level, message, data) => logAgent(level, message, data),
  })
  const service = new CompanyService({
    store,
    docker,
    template,
    templateDir,
    hooks: {
      beforePause: (id) => manager.pauseCompany(id),
      afterResume: (id) => manager.resumeCompany(id),
      beforeArchive: (id) => manager.archiveCompany(id),
    },
  })
  // 流程引擎（#64）
  const flowDirectory = new StoreFlowDirectory(store)
  const engine = new FlowEngine({
    manager,
    bus,
    directory: flowDirectory,
    store: new CaseStore(config.dataDir, (msg) => console.warn(`[警告] ${msg}`)),
    settings: { ...config.flow, mode: agentCfg.defaultMode },
    log: (level, message, data) => logAgent(level, message, data),
  })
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
        })
      : null
  const app = buildApp({
    service,
    version: pkg.version,
    dockerEnabled: docker.enabled,
    logger: { level: config.logLevel },
    agents: { manager, bus, devRoutes: agentCfg.devRoutes },
    flow: { engine, devRoutes: agentCfg.devRoutes },
    telegram: { status: () => (telegram ? telegram.status() : { enabled: false }) },
  })
  logAgent = (level, message, data) => app.log[level](data ?? {}, message)
  await manager.init()
  // 流程引擎要在 agent 執行層之後啟動：重新啟動時接續上次的案件
  await engine.init()
  // 機器人在流程引擎之後啟動：補送機器人沒開時開出來的問題與確認
  if (telegram) await telegram.start()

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
      flow: config.flow,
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
  if (docker.enabled && !(await docker.isAvailable())) {
    app.log.warn(
      '連不到 Docker（Docker Desktop 有開嗎？）；開公司時容器會標成 error，開好 Docker 後按「恢復」重試',
    )
  }

  const shutdown = async (signal: string) => {
    app.log.info(`收到 ${signal}，關閉伺服器`)
    await telegram?.stop()
    await engine.close()
    await manager.close()
    await app.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  await app.listen({ host: config.host, port: config.port })
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildApp } from './app.ts'
import { CompanyService } from './companies/companyService.ts'
import { CompanyStore } from './companies/companyStore.ts'
import { REPO_ROOT, loadServerConfig } from './config.ts'
import { loadCompanyConfigDir } from './configLoader.ts'
import { execFileRunner } from './docker/commandRunner.ts'
import { DockerManager } from './docker/dockerManager.ts'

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
  const service = new CompanyService({ store, docker, template, templateDir })
  const app = buildApp({
    service,
    version: pkg.version,
    dockerEnabled: docker.enabled,
    logger: { level: config.logLevel },
  })

  app.log.info(
    {
      dataDir: config.dataDir,
      templateDir,
      docker: config.docker.enabled,
      image: config.docker.image,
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

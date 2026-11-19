import { ref } from 'vue'
import { defineStore } from 'pinia'
import type {
  AgentEvent,
  AgentStatus,
  FakeOutcome,
  InjectRateLimitRequest,
  PlatformEvent,
  QuotaStatus,
  SlotsInfo,
} from '@pixel-ai-office/shared'
import * as api from '@/api/agents'

export interface EventLine {
  id: number
  text: string
}

function keyOf(a: Pick<AgentStatus, 'companyId' | 'departmentId' | 'agentId'>): string {
  return `${a.companyId}/${a.departmentId}/${a.agentId}`
}

/** 一個事件的一行說明（除錯頁的「最近事件」用） */
export function describeEvent(e: AgentEvent): string {
  switch (e.type) {
    case 'session.started':
      return `開始新對話（${e.mode}）`
    case 'tool.started':
      return `用工具 ${e.tool}（${e.kind}）${e.detail ? `：${e.detail}` : ''}`
    case 'tool.finished':
      return `工具 ${e.tool} ${e.ok ? '完成' : '失敗'}`
    case 'assistant.text':
      return `說：${e.text}`
    case 'waiting.user':
      return `等使用者回答：${e.question}`
    case 'notice':
      return `通知：${e.message}`
    case 'turn.finished':
      return `第 ${e.turn} 輪結束`
    case 'usage':
      return `用量：輸入 ${e.inputTokens ?? '?'}、輸出 ${e.outputTokens ?? '?'} tokens`
    case 'rate_limit':
      return `額度狀況：${e.status}`
    case 'error':
      return `錯誤：${e.message}`
    case 'deliverable':
      return `交付（${e.deliverable.decision}）：${e.deliverable.done}`
    case 'session.finished':
      return `結束（${e.outcome}）：${e.summary}`
  }
}

export const useAgentsStore = defineStore('agents', () => {
  const agents = ref<AgentStatus[]>([])
  const slots = ref<SlotsInfo>({ used: 0, max: 3, queued: 0 })
  const quota = ref<QuotaStatus | null>(null)
  const auth = ref('none')
  const defaultMode = ref<'fake' | 'claude'>('fake')
  const loading = ref(false)
  const connected = ref(false)
  const error = ref<string | null>(null)
  const recent = ref<EventLine[]>([])
  let source: EventSource | null = null
  let nextLine = 1

  function fail(err: unknown): void {
    error.value = err instanceof Error ? err.message : String(err)
  }

  async function load(): Promise<void> {
    loading.value = true
    try {
      const res = await api.listAgents()
      agents.value = res.agents
      slots.value = res.slots
      quota.value = res.quota
      auth.value = res.auth
      defaultMode.value = res.defaultMode
      error.value = null
    } catch (err) {
      fail(err)
    } finally {
      loading.value = false
    }
  }

  function upsert(a: AgentStatus): void {
    const k = keyOf(a)
    const i = agents.value.findIndex((x) => keyOf(x) === k)
    if (i === -1) agents.value.push(a)
    else agents.value.splice(i, 1, a)
  }

  function addLine(text: string): void {
    recent.value.unshift({ id: nextLine++, text })
    if (recent.value.length > 40) recent.value.length = 40
  }

  function apply(e: PlatformEvent): void {
    switch (e.type) {
      case 'agent.status':
        upsert(e.agent)
        break
      case 'slots.updated':
        slots.value = { used: e.used, max: e.max, queued: e.queued }
        break
      case 'quota.updated':
        if (quota.value) quota.value = { ...quota.value, snapshot: e.snapshot }
        break
      case 'quota.paused':
        if (quota.value) quota.value = { ...quota.value, paused: e.pause }
        addLine(`⚠ ${e.pause.reason}`)
        break
      case 'quota.resumed':
        if (quota.value) quota.value = { ...quota.value, paused: null }
        addLine('額度暫停已解除')
        break
      case 'run.event':
        addLine(`${e.companyId}/${e.agentId}：${describeEvent(e.event)}`)
        break
      case 'run.updated':
        break
    }
  }

  /** 連上即時事件；連上（ready）時重新載入一次，避免漏掉連線前的變化 */
  function connect(): void {
    if (source || typeof EventSource === 'undefined') return
    source = new EventSource(api.AGENT_STREAM_URL)
    source.addEventListener('ready', () => {
      connected.value = true
      void load()
    })
    source.onerror = () => {
      connected.value = false
    }
    const types: PlatformEvent['type'][] = [
      'agent.status',
      'slots.updated',
      'quota.updated',
      'quota.paused',
      'quota.resumed',
      'run.event',
      'run.updated',
    ]
    for (const t of types) {
      source.addEventListener(t, (ev) => {
        try {
          apply(JSON.parse((ev as MessageEvent<string>).data) as PlatformEvent)
        } catch {
          // 看不懂的事件略過
        }
      })
    }
  }

  function disconnect(): void {
    source?.close()
    source = null
    connected.value = false
  }

  async function startFake(a: AgentStatus, prompt: string, outcome: FakeOutcome): Promise<void> {
    error.value = null
    try {
      await api.startFakeRun(a.companyId, a.departmentId, a.agentId, prompt, outcome)
      if (!connected.value) await load()
    } catch (err) {
      fail(err)
    }
  }

  async function cancel(runId: string): Promise<void> {
    error.value = null
    try {
      await api.cancelRun(runId)
      if (!connected.value) await load()
    } catch (err) {
      fail(err)
    }
  }

  async function setQuota(fiveHour: number, weekly: number): Promise<void> {
    error.value = null
    try {
      quota.value = await api.setFakeQuota(fiveHour, weekly)
    } catch (err) {
      fail(err)
    }
  }

  async function injectRateLimit(body: InjectRateLimitRequest): Promise<void> {
    error.value = null
    try {
      quota.value = await api.injectRateLimit(body)
    } catch (err) {
      fail(err)
    }
  }

  async function resumeQuota(): Promise<void> {
    error.value = null
    try {
      quota.value = await api.resumeQuota()
    } catch (err) {
      fail(err)
    }
  }

  return {
    agents,
    slots,
    quota,
    auth,
    defaultMode,
    loading,
    connected,
    error,
    recent,
    load,
    apply,
    connect,
    disconnect,
    startFake,
    cancel,
    setQuota,
    injectRateLimit,
    resumeQuota,
  }
})

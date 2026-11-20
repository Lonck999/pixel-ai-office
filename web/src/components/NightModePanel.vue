<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { MorningReport, NightModeStatus } from '@pixel-ai-office/shared'
import { getNightMode, listMorningReports } from '@/api/nightMode'
import {
  criticalAlertViews,
  nightModeView,
  reportTelegramText,
  reportTitle,
} from '@/building/nightMode'
import { useNightModeEvents } from '@/building/useNightModeEvents'

/**
 * 夜間自動模式（docs/12）：現在是白天還是夜間自動、暫停時排好的自動恢復時間、
 * 晚上排著的通知數、重大失敗橫幅；完整版（/agents）還列出晨報。
 * 換時段等變化靠 SSE（night_mode.updated、alert.critical）馬上更新，輪詢當備援
 */
const props = withDefaults(
  defineProps<{ compact?: boolean; pauseAtPercent?: number; pollMs?: number }>(),
  { compact: false, pauseAtPercent: 20, pollMs: 30_000 },
)

const status = ref<NightModeStatus | null>(null)
const reports = ref<MorningReport[]>([])
const error = ref<string | null>(null)
const view = computed(() => nightModeView(status.value, props.pauseAtPercent))
const DISMISS_KEY = 'pao.dismissedCriticalAlerts'
const dismissed = ref<Set<string>>(loadDismissed())
const alerts = computed(() => criticalAlertViews(status.value, dismissed.value))
let timer: ReturnType<typeof setInterval> | null = null

function loadDismissed(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISS_KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/** 「知道了」：這台瀏覽器不再顯示這則（記在 localStorage，最多記 100 則） */
function dismiss(id: string): void {
  const next = new Set(dismissed.value)
  next.add(id)
  dismissed.value = next
  try {
    globalThis.localStorage?.setItem(DISMISS_KEY, JSON.stringify([...next].slice(-100)))
  } catch {
    // 存不了就只在這次畫面有效
  }
}

const events = useNightModeEvents(() => void refresh())

async function refresh(): Promise<void> {
  try {
    status.value = await getNightMode()
    if (!props.compact) reports.value = await listMorningReports()
    error.value = null
  } catch (err) {
    // 後端沒有夜間模式（舊版）或連不到：不擋畫面
    error.value = err instanceof Error ? err.message : String(err)
  }
}

onMounted(() => {
  void refresh()
  timer = setInterval(() => void refresh(), props.pollMs)
  events.connect()
})

onUnmounted(() => {
  if (timer) clearInterval(timer)
})

defineExpose({ refresh, dismiss })
</script>

<template>
  <section
    v-if="view"
    class="night"
    :class="{ compact, on: view.night }"
    data-test="night-mode"
    aria-label="夜間自動模式"
  >
    <div v-if="alerts.length > 0" class="alerts" role="alert" data-test="critical-alerts">
      <div v-for="a in alerts" :key="a.id" class="alert" :data-alert="a.id">
        <strong>🚨 重大失敗：{{ a.title }}</strong>
        <button type="button" class="dismiss" @click="dismiss(a.id)">知道了</button>
        <p>{{ a.reason }}</p>
        <p>平台處理：{{ a.action }}</p>
        <p class="sub">{{ a.meta }}</p>
      </div>
    </div>
    <div class="head">
      <span class="badge" :class="{ on: view.night }" data-test="night-mode-label">
        {{ view.night ? '🌙' : '☀️' }} {{ view.label }}
      </span>
      <span class="sub">{{ view.windowText }}</span>
    </div>
    <p v-if="view.nextText" class="sub" data-test="night-mode-next">{{ view.nextText }}</p>
    <p v-if="view.resumeText" class="resume" role="status" data-test="night-mode-resume">
      {{ view.resumeText }}
    </p>
    <p v-if="view.noAutoResumeText" class="warn" data-test="night-mode-no-resume">
      不自動恢復：{{ view.noAutoResumeText }}
    </p>
    <p v-if="view.queuedText" class="sub" data-test="night-mode-queued">{{ view.queuedText }}</p>
    <p v-if="!compact" class="sub">{{ view.rulesText }}</p>
    <p v-if="compact && status?.lastReport" class="sub">
      <RouterLink to="/agents#morning-report">看晨報</RouterLink>
    </p>
    <div v-if="!compact" id="morning-report" class="reports">
      <h3>晨報</h3>
      <p v-if="reports.length === 0" class="sub" data-test="no-reports">
        還沒有晨報（夜間結束時會產生一份）
      </p>
      <details
        v-for="(r, i) in reports.slice(0, 7)"
        :key="r.id"
        :open="i === 0"
        :data-report="r.id"
      >
        <summary>
          {{ reportTitle(r) }}・{{ r.runs.total }} 件工作・等你 {{ r.waiting.length }} 項・{{
            reportTelegramText(r)
          }}
        </summary>
        <pre class="text">{{ r.text }}</pre>
        <ul v-if="r.waiting.length > 0" class="waiting">
          <li v-for="w in r.waiting" :key="w.id">
            <a :href="w.url.replace(/^https?:\/\/[^/]+/, '')">
              {{ w.companyName }}／{{ w.caseTitle }}：{{ w.text }}
            </a>
          </li>
        </ul>
      </details>
    </div>
  </section>
</template>

<style scoped>
.night {
  border: 1px solid #ddd;
  border-radius: 6px;
  padding: 10px 12px;
  margin-bottom: 12px;
  background: #fffdf3;
}
.night.on {
  background: #eef0ff;
  border-color: #9aa5e6;
}
.head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}
.badge {
  font-weight: bold;
  border-radius: 4px;
  padding: 1px 8px;
  background: #ffe8a3;
}
.badge.on {
  background: #3b3f8f;
  color: #fff;
}
.sub {
  font-size: 12px;
  color: #555;
  margin: 4px 0;
}
.resume {
  font-weight: bold;
  color: #3b3f8f;
  margin: 4px 0;
}
.warn {
  color: #9a5b00;
  font-size: 13px;
  margin: 4px 0;
}
.reports h3 {
  font-size: 14px;
  margin: 8px 0 4px;
}
.text {
  white-space: pre-wrap;
  font-size: 12px;
  background: #fff;
  border: 1px solid #eee;
  padding: 8px;
  max-height: 420px;
  overflow: auto;
}
.waiting {
  font-size: 13px;
}
.alerts {
  margin-bottom: 8px;
}
.alert {
  background: #fdecea;
  border: 1px solid #e0a19b;
  border-radius: 4px;
  padding: 6px 8px;
  margin-bottom: 6px;
  color: #6b1a12;
  font-size: 13px;
}
.alert p {
  margin: 2px 0;
}
.dismiss {
  float: right;
  font-size: 12px;
}
</style>

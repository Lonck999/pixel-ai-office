<script setup lang="ts">
import { computed } from 'vue'
import type { QuotaStatus, SlotsInfo } from '@pixel-ai-office/shared'
import { quotaBars, quotaExtraRows, quotaPauseText, quotaSourceInfo } from '@/building/quota'

/**
 * 額度條（5 小時、每週；20% 暫停線；重置時間用台灣時間）、來源（實際／假／未知）與最後更新時間、
 * 其他額度（真的額度才有）、暫停橫幅＋恢復按鈕、全平台名額與排隊數
 */
const props = defineProps<{
  quota: QuotaStatus | null
  slots: SlotsInfo | null
  resuming: boolean
  resumeError: string | null
}>()
const emit = defineEmits<{ resume: [] }>()

const bars = computed(() => quotaBars(props.quota))
const pauseText = computed(() => quotaPauseText(props.quota))
const extras = computed(() => quotaExtraRows(props.quota))
const source = computed(() => quotaSourceInfo(props.quota))
</script>

<template>
  <section class="quota" aria-labelledby="quota-title">
    <h2 id="quota-title">額度與名額</h2>
    <p class="source" data-testid="quota-source">
      <span :class="['badge', source.kind]">{{ source.label }}</span>
      <span v-if="source.updatedText" class="updated">最後更新 {{ source.updatedText }}</span>
    </p>
    <div v-if="pauseText" class="banner" role="alert" data-testid="quota-banner">
      <strong
        >{{ quota?.paused?.hardLimit?.length ? '額度已達上限' : '額度不足' }}，已全部暫停</strong
      >
      <p>{{ pauseText }}</p>
      <button type="button" :disabled="resuming" @click="emit('resume')">
        {{ resuming ? '恢復中…' : '恢復' }}
      </button>
      <p v-if="resumeError" class="error">{{ resumeError }}</p>
    </div>
    <div v-for="b in bars" :key="b.key" class="bar-row" :data-quota="b.key">
      <div class="bar-label">
        <span>
          {{ b.label }}
          <span v-if="b.statusText" :class="['status', b.level]">（{{ b.statusText }}）</span>
        </span>
        <span :class="['value', b.level]">{{ b.text }}</span>
      </div>
      <div
        class="bar"
        role="meter"
        :aria-label="`${b.label}剩下的比例`"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="b.remaining ?? undefined"
        :aria-valuetext="
          b.remaining === null ? '不知道' : `剩 ${b.remaining}%，${b.line}% 以下暫停`
        "
      >
        <div :class="['fill', b.level]" :style="{ width: `${b.fill}%` }"></div>
        <div class="line" :style="{ left: `${b.line}%` }" :title="`${b.line}% 暫停線`"></div>
      </div>
      <div class="bar-sub">
        <span>{{ b.line }}% 以下全部暫停</span>
        <span v-if="b.resetsText">{{ b.resetsText }} 重置（台灣時間）</span>
      </div>
    </div>
    <ul v-if="extras.length > 0" class="extras" data-testid="quota-extras">
      <li v-for="x in extras" :key="x.id" :data-quota="x.id">
        <span>{{ x.label }}</span>
        <span :class="['value', x.level]">{{ x.text }}</span>
        <span v-if="x.resetsText" class="sub">{{ x.resetsText }} 重置</span>
      </li>
    </ul>
    <p v-if="source.note" class="note" data-testid="quota-note">{{ source.note }}</p>
    <dl class="slots" data-testid="slots">
      <dt>同時在跑</dt>
      <dd>{{ slots ? `${slots.used}／${slots.max}` : '—' }}</dd>
      <dt>排隊中</dt>
      <dd>{{ slots ? slots.queued : '—' }}</dd>
    </dl>
  </section>
</template>

<style scoped>
.quota h2 {
  font-size: 16px;
  margin: 0 0 8px;
}
.banner {
  background: #fff1d6;
  border: 2px solid #e0a526;
  border-radius: 6px;
  padding: 8px 10px;
  margin-bottom: 10px;
}
.banner p {
  margin: 4px 0;
  font-size: 13px;
}
.bar-row {
  margin-bottom: 10px;
}
.bar-label,
.bar-sub {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
}
.bar-sub {
  font-size: 11px;
  color: #666;
}
.bar {
  position: relative;
  height: 14px;
  background: #e8e4da;
  border: 2px solid #4a4e69;
  margin: 2px 0;
  image-rendering: pixelated;
}
.fill {
  height: 100%;
  background: #3fae7a;
}
.fill.warn {
  background: #e0a526;
}
.fill.low {
  background: #e5343d;
}
.line {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 2px;
  background: #23252f;
}
.value.low {
  color: #c4202a;
  font-weight: bold;
}
.value.warn {
  color: #9a6a00;
}
.slots {
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  gap: 2px 12px;
  margin: 8px 0 0;
  font-size: 14px;
}
.slots dd {
  margin: 0;
  font-weight: bold;
}
.source {
  display: flex;
  gap: 8px;
  align-items: center;
  margin: 0 0 6px;
  font-size: 12px;
}
.badge {
  border: 2px solid #4a4e69;
  padding: 0 6px;
  font-weight: bold;
}
.badge.real {
  background: #d7f2e3;
}
.badge.fake {
  background: #e8e4da;
}
.badge.unknown {
  background: #fff1d6;
}
.updated {
  color: #666;
}
.status {
  font-size: 11px;
}
.status.low {
  color: #c4202a;
}
.status.warn {
  color: #9a6a00;
}
.extras {
  list-style: none;
  padding: 0;
  margin: 0 0 8px;
  font-size: 12px;
}
.extras li {
  display: flex;
  gap: 8px;
}
.extras .sub {
  color: #666;
}
.note {
  font-size: 12px;
  color: #666;
  margin: 0 0 4px;
}
.error {
  color: #b00020;
}
</style>

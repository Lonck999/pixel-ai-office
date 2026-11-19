<script setup lang="ts">
import { computed } from 'vue'
import type { QuotaStatus, SlotsInfo } from '@pixel-ai-office/shared'
import { quotaBars, quotaPauseText } from '@/building/quota'

/** 額度條（5 小時、每週；20% 暫停線）、暫停橫幅＋恢復按鈕、全平台名額與排隊數 */
const props = defineProps<{
  quota: QuotaStatus | null
  slots: SlotsInfo | null
  resuming: boolean
  resumeError: string | null
}>()
const emit = defineEmits<{ resume: [] }>()

const bars = computed(() => quotaBars(props.quota))
const pauseText = computed(() => quotaPauseText(props.quota))
const source = computed(() => props.quota?.snapshot?.source ?? null)
</script>

<template>
  <section class="quota" aria-labelledby="quota-title">
    <h2 id="quota-title">額度與名額</h2>
    <div v-if="pauseText" class="banner" role="alert" data-testid="quota-banner">
      <strong>額度不足，已全部暫停</strong>
      <p>{{ pauseText }}</p>
      <button type="button" :disabled="resuming" @click="emit('resume')">
        {{ resuming ? '恢復中…' : '恢復' }}
      </button>
      <p v-if="resumeError" class="error">{{ resumeError }}</p>
    </div>
    <div v-for="b in bars" :key="b.key" class="bar-row" :data-quota="b.key">
      <div class="bar-label">
        <span>{{ b.label }}</span>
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
        <span v-if="b.resetsText">{{ b.resetsText }} 重置</span>
      </div>
    </div>
    <p v-if="source === 'fake'" class="note">目前是假額度（開發用），還沒接真的 Claude 額度。</p>
    <p v-else-if="!quota?.snapshot" class="note">讀不到額度（不會因此暫停）。</p>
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
.note {
  font-size: 12px;
  color: #666;
  margin: 0 0 4px;
}
.error {
  color: #b00020;
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import type { FloorSummary } from '@/building/floorState'

/** 滑過樓層時的提示：這家公司的各狀態人數、進行中案件、做到哪一關 */
const props = defineProps<{ floor: FloorSummary; x: number; y: number }>()

const style = computed(() => {
  // 靠右下顯示；太靠右或太靠下就翻到另一邊
  const w = 260
  const left = props.x + 16 + w > window.innerWidth ? props.x - w - 12 : props.x + 16
  const top = Math.min(props.y + 12, window.innerHeight - 200)
  return { left: `${Math.max(4, left)}px`, top: `${Math.max(4, top)}px`, width: `${w}px` }
})
</script>

<template>
  <div class="floor-tooltip" role="tooltip" :style="style" data-testid="floor-tooltip">
    <div class="head">
      <strong>{{ floor.level }}F　{{ floor.name }}</strong>
      <span v-if="floor.priority" class="tag prio">優先</span>
      <span v-if="floor.status === 'paused'" class="tag paused">公司暫停</span>
      <span v-else-if="floor.pause === 'quota'" class="tag paused">額度暫停</span>
    </div>
    <dl>
      <dt>工作中</dt>
      <dd>{{ floor.counts.running }}</dd>
      <dt>排隊</dt>
      <dd>{{ floor.counts.queued }}</dd>
      <dt>等你回答</dt>
      <dd :class="{ hot: floor.counts.waiting_user > 0 }">{{ floor.counts.waiting_user }}</dd>
      <dt>等別的部門交付</dt>
      <dd>{{ floor.counts.waiting_handoff }}</dd>
      <dt>閒置</dt>
      <dd>{{ floor.counts.idle }}</dd>
      <dt v-if="floor.counts.paused">暫停</dt>
      <dd v-if="floor.counts.paused">{{ floor.counts.paused }}</dd>
      <dt>待你處理</dt>
      <dd :class="{ hot: floor.alertCount > 0 }">{{ floor.alertCount }}</dd>
      <dt>進行中案件</dt>
      <dd>{{ floor.openCases }}</dd>
    </dl>
    <p v-if="floor.phase" class="phase">
      <span class="label">目前：</span>{{ floor.phase }}
      <span class="case">（{{ floor.phaseCaseTitle }}）</span>
    </p>
    <p v-else class="phase muted">沒有進行中的案件</p>
    <p class="hint">點一下進辦公室</p>
  </div>
</template>

<style scoped>
.floor-tooltip {
  position: fixed;
  z-index: 30;
  pointer-events: none;
  background: #23252f;
  color: #f4f1e8;
  border: 2px solid #ffe36b;
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 13px;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}
.head {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 4px;
}
dl {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 1px 12px;
  margin: 4px 0;
}
dd {
  margin: 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.hot {
  color: #ff8a8a;
  font-weight: bold;
}
.tag {
  font-size: 11px;
  border-radius: 3px;
  padding: 0 4px;
}
.prio {
  background: #ffe08a;
  color: #4a3500;
}
.paused {
  background: #3d6fb6;
  color: #fff;
}
.phase {
  margin: 4px 0 0;
}
.case,
.muted,
.hint {
  color: #b9b6c9;
}
.hint {
  margin: 4px 0 0;
  font-size: 11px;
}
</style>

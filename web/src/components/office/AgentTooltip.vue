<script setup lang="ts">
import { computed } from 'vue'
import type { TooltipInfo } from '@/office/viewModel'

// 滑過角色時的小提示：名字、部門、狀態、正在做的工作、最後一個事件

const props = defineProps<{ info: TooltipInfo; x: number; y: number }>()

// 靠近視窗右邊或下面時往左上翻，避免被切掉
const style = computed(() => {
  const w = typeof window === 'undefined' ? 1024 : window.innerWidth
  const h = typeof window === 'undefined' ? 768 : window.innerHeight
  const left = props.x + 260 > w ? props.x - 252 : props.x + 14
  const top = props.y + 140 > h ? props.y - 130 : props.y + 14
  return { left: `${Math.max(4, left)}px`, top: `${Math.max(4, top)}px` }
})
</script>

<template>
  <div class="tooltip" role="tooltip" :style="style" data-test="tooltip">
    <div class="name">
      <span class="dot" :style="{ background: info.color }"></span>
      <strong>{{ info.name }}</strong>
      <span class="dept">{{ info.departmentName }}</span>
    </div>
    <div class="state">{{ info.stateText }}</div>
    <div v-if="info.work" class="work">工作：{{ info.work }}</div>
    <div v-if="info.lastEvent" class="last">最後事件：{{ info.lastEvent }}</div>
  </div>
</template>

<style scoped>
.tooltip {
  position: fixed;
  z-index: 20;
  width: 240px;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(24, 26, 38, 0.95);
  color: #f2f2f2;
  font-size: 13px;
  line-height: 1.45;
  pointer-events: none;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}
.name {
  display: flex;
  gap: 6px;
  align-items: center;
}
.dot {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  flex: none;
}
.dept {
  color: #b9bdd6;
  font-size: 12px;
}
.state {
  margin-top: 2px;
  color: #ffe08a;
  word-break: break-word;
}
.work,
.last {
  color: #d4d7ea;
  word-break: break-word;
}
</style>

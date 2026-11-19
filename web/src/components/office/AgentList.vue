<script setup lang="ts">
import type { AgentListItem } from '@/office/viewModel'

// 給鍵盤與螢幕報讀器用的 agent 清單（畫面上的角色都在這裡，Tab 可以逐一選取）

defineProps<{ items: AgentListItem[]; selectedId: string | null }>()
const emit = defineEmits<{ select: [agentId: string] }>()
</script>

<template>
  <section class="agent-list" aria-labelledby="agent-list-title">
    <h2 id="agent-list-title">agent 清單（{{ items.length }} 位）</h2>
    <ul>
      <li v-for="a in items" :key="a.agentId">
        <button
          type="button"
          :aria-pressed="selectedId === a.agentId"
          :class="{ selected: selectedId === a.agentId, [`s-${a.state}`]: true }"
          :data-test="`agent-item-${a.agentId}`"
          @click="emit('select', a.agentId)"
        >
          <span class="dot" :style="{ background: a.color }" aria-hidden="true"></span>
          <span class="name">{{ a.name }}</span>
          <span class="dept">{{ a.departmentName }}</span>
          <span class="state">{{ a.stateText }}</span>
        </button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
h2 {
  font-size: 15px;
  margin: 0 0 6px;
}
ul {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 4px 10px;
}
button {
  width: 100%;
  display: grid;
  grid-template-columns: 12px auto 1fr;
  grid-template-rows: auto auto;
  column-gap: 6px;
  align-items: center;
  text-align: left;
  padding: 5px 8px;
  border: 1px solid #ddd;
  border-radius: 6px;
  background: #fff;
  cursor: pointer;
  font: inherit;
  font-size: 13px;
}
button:focus-visible {
  outline: 3px solid #2f6fdb;
  outline-offset: 1px;
}
button.selected {
  border-color: #e0a526;
  background: #fff8e1;
}
.dot {
  width: 10px;
  height: 10px;
  border-radius: 2px;
}
.name {
  font-weight: bold;
}
.dept {
  color: #666;
}
.state {
  grid-column: 2 / 4;
  color: #333;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.s-waiting_user .state {
  color: #c0261a;
  font-weight: bold;
}
.s-paused .state {
  color: #777;
}
</style>

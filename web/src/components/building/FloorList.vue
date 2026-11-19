<script setup lang="ts">
import { RouterLink } from 'vue-router'
import type { FloorSummary } from '@/building/floorState'
import { floorStatusText } from '@/building/floorState'

/**
 * 大樓的文字版（鍵盤、報讀器、手機都能用）＋每家公司的管理按鈕：暫停／恢復、設成優先、結束公司。
 * 順序跟畫面上一樣：最上面一層在最前面。
 */
defineProps<{ floors: FloorSummary[]; busyId: string | null }>()
const emit = defineEmits<{
  pause: [id: string]
  resume: [id: string]
  priority: [id: string, value: boolean]
  archive: [floor: FloorSummary]
}>()
</script>

<template>
  <section class="floor-list" aria-labelledby="floor-list-title">
    <h2 id="floor-list-title">各樓層（文字版）</h2>
    <p v-if="floors.length === 0" class="empty">還沒有公司。</p>
    <ol v-else>
      <li
        v-for="f in floors"
        :key="f.companyId"
        :data-floor="f.companyId"
        :class="{ alert: f.alert, paused: f.status === 'paused' }"
      >
        <div class="main">
          <span class="level">{{ f.level }}F</span>
          <RouterLink :to="`/companies/${encodeURIComponent(f.companyId)}/office`" class="name">
            {{ f.name }}
          </RouterLink>
          <span v-if="f.priority" class="tag prio">優先</span>
          <span v-if="f.status === 'paused'" class="tag paused">暫停中</span>
          <span v-if="f.alert" class="tag bang">！等你 {{ f.alertCount }}</span>
        </div>
        <div class="status">{{ floorStatusText(f) }}</div>
        <div class="phase">
          {{ f.phase ? `${f.phase}（${f.phaseCaseTitle}）` : '沒有進行中的案件' }}
          <span v-if="f.openCases > 1" class="more">，共 {{ f.openCases }} 件進行中</span>
        </div>
        <div class="actions">
          <button
            v-if="f.status === 'active'"
            type="button"
            :disabled="busyId !== null"
            @click="emit('pause', f.companyId)"
          >
            暫停
          </button>
          <button
            v-else
            type="button"
            :disabled="busyId !== null"
            @click="emit('resume', f.companyId)"
          >
            恢復
          </button>
          <button
            type="button"
            :aria-pressed="f.priority"
            :disabled="busyId !== null"
            @click="emit('priority', f.companyId, !f.priority)"
          >
            {{ f.priority ? '取消優先' : '設為優先' }}
          </button>
          <button
            type="button"
            class="danger"
            :disabled="busyId !== null"
            @click="emit('archive', f)"
          >
            結束公司
          </button>
          <span v-if="busyId === f.companyId" class="busy">處理中…</span>
        </div>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.floor-list h2 {
  font-size: 16px;
  margin: 0 0 8px;
}
ol {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
li {
  border: 1px solid #e3dfd3;
  border-left: 6px solid #b5654a;
  border-radius: 6px;
  padding: 8px 10px;
  background: #fffdf6;
}
li.alert {
  border-left-color: #e5343d;
}
li.paused {
  border-left-color: #3d6fb6;
  background: #f1f3f8;
}
.main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.level {
  font-weight: bold;
  color: #4a4e69;
  min-width: 2.5em;
}
.name {
  font-weight: bold;
}
.status,
.phase {
  font-size: 13px;
  color: #444;
  margin-top: 2px;
}
.more {
  color: #777;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.tag {
  font-size: 12px;
  border-radius: 4px;
  padding: 0 4px;
}
.prio {
  background: #ffe08a;
}
.paused {
  background: #dbe6f7;
}
.tag.paused {
  background: #3d6fb6;
  color: #fff;
}
.bang {
  background: #e5343d;
  color: #fff;
}
.danger {
  color: #b00020;
}
.busy {
  font-size: 12px;
  color: #666;
}
.empty {
  color: #666;
}
</style>

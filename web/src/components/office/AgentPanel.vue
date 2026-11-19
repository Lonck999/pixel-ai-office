<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import type { AgentStatus, CaseQuestion } from '@pixel-ai-office/shared'
import type { EventLine } from '@/office/officeFeed'

/** 點角色打開的側邊面板：狀態、正在做的工作、最近事件、待回答的問題（附連結到 /cases 回答） */
const props = defineProps<{
  agent: AgentStatus
  stateText: string
  color: string
  work: { caseId: string; caseTitle: string; workItem: string | null } | null
  events: EventLine[]
  questions: CaseQuestion[]
  companyId: string
}>()

const emit = defineEmits<{ close: [] }>()

const closeBtn = ref<HTMLButtonElement | null>(null)

const answerCaseId = computed(() => props.questions[0]?.caseId ?? props.work?.caseId ?? null)

function time(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

onMounted(() => {
  // 打開時把焦點移到面板（鍵盤使用者知道面板開了）
  void nextTick(() => closeBtn.value?.focus())
})
</script>

<template>
  <aside
    class="panel"
    role="dialog"
    aria-modal="false"
    :aria-label="`${agent.agentName} 的詳細資料`"
    data-test="agent-panel"
    @keydown.esc="emit('close')"
  >
    <header :style="{ borderColor: color }">
      <div>
        <h2>{{ agent.agentName }}</h2>
        <p class="dept">{{ agent.departmentName }}</p>
      </div>
      <button
        ref="closeBtn"
        type="button"
        class="close"
        aria-label="關閉面板"
        @click="emit('close')"
      >
        ✕
      </button>
    </header>

    <section>
      <h3>狀態</h3>
      <p class="state" data-test="panel-state">{{ stateText }}</p>
      <p v-if="work" class="work">
        案件：{{ work.caseTitle }}<span v-if="work.workItem">／{{ work.workItem }}</span>
      </p>
    </section>

    <section v-if="agent.state === 'waiting_user' || questions.length" data-test="panel-question">
      <h3>等你回答</h3>
      <ul v-if="questions.length" class="questions">
        <li v-for="q in questions" :key="q.id">{{ q.text }}</li>
      </ul>
      <p v-else-if="agent.question">{{ agent.question }}</p>
      <RouterLink
        class="answer"
        :to="{
          path: '/cases',
          query: answerCaseId ? { company: companyId, case: answerCaseId } : { company: companyId },
        }"
        data-test="answer-link"
      >
        到案件頁回答 →
      </RouterLink>
    </section>

    <section>
      <h3>最近事件</h3>
      <ol v-if="events.length" class="events" data-test="panel-events">
        <li v-for="e in events" :key="e.key">
          <time :datetime="e.at">{{ time(e.at) }}</time>
          <span>{{ e.text }}</span>
        </li>
      </ol>
      <p v-else class="empty">還沒有事件</p>
    </section>
  </aside>
</template>

<style scoped>
.panel {
  background: #fff;
  border: 1px solid #ddd;
  border-radius: 8px;
  padding: 12px 14px;
  font-size: 14px;
  overflow: auto;
  max-height: 100%;
}
header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  border-left: 6px solid;
  padding-left: 8px;
}
h2 {
  margin: 0;
  font-size: 18px;
}
h3 {
  margin: 14px 0 4px;
  font-size: 14px;
  color: #555;
}
.dept {
  margin: 2px 0 0;
  color: #666;
}
.close {
  border: none;
  background: transparent;
  font-size: 18px;
  cursor: pointer;
  padding: 2px 6px;
}
.state {
  margin: 0;
  font-weight: bold;
  word-break: break-word;
}
.work {
  margin: 4px 0 0;
  color: #444;
}
.questions {
  margin: 0;
  padding-left: 18px;
}
.answer {
  display: inline-block;
  margin-top: 6px;
  padding: 4px 10px;
  border-radius: 4px;
  background: #d62d20;
  color: #fff;
  text-decoration: none;
  font-weight: bold;
}
.events {
  list-style: none;
  margin: 0;
  padding: 0;
}
.events li {
  display: flex;
  gap: 8px;
  padding: 3px 0;
  border-bottom: 1px dashed #eee;
  word-break: break-word;
}
.events time {
  color: #888;
  flex: none;
  font-variant-numeric: tabular-nums;
}
.empty {
  color: #888;
}
</style>

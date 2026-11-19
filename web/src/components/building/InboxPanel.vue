<script setup lang="ts">
import { RouterLink } from 'vue-router'
import type { InboxItem } from '@/building/inbox'
import { waitedText } from '@/building/inbox'

/** 「待你處理」：所有公司的問題與確認關卡，點了到案件頁回答 */
defineProps<{ items: InboxItem[]; now: number }>()
</script>

<template>
  <section class="inbox" aria-labelledby="inbox-title">
    <h2 id="inbox-title">
      待你處理
      <span class="count" :class="{ zero: items.length === 0 }">{{ items.length }}</span>
    </h2>
    <p v-if="items.length === 0" class="empty">目前沒有要你回答或確認的事。</p>
    <ul v-else>
      <li v-for="it in items" :key="`${it.kind}:${it.id}`" :data-inbox="it.id">
        <RouterLink :to="it.href" class="item">
          <span class="bang" aria-hidden="true">!</span>
          <span class="body">
            <span class="title">
              {{ it.title }}
              <span class="kind">{{ it.kind === 'gate' ? '確認關卡' : '問題' }}</span>
            </span>
            <span class="meta">
              <span v-if="it.priority" class="prio">優先</span>
              {{ it.companyName }}・{{ it.caseTitle }}・等了 {{ waitedText(it.createdAt, now) }}
            </span>
            <span v-if="it.detail" class="detail">{{ it.detail }}</span>
          </span>
        </RouterLink>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.inbox h2 {
  font-size: 16px;
  margin: 0 0 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.count {
  background: #e5343d;
  color: #fff;
  border-radius: 10px;
  padding: 0 8px;
  font-size: 13px;
}
.count.zero {
  background: #9a98a8;
}
ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 320px;
  overflow: auto;
}
.item {
  display: flex;
  gap: 8px;
  padding: 8px;
  border: 1px solid #e3dfd3;
  border-radius: 6px;
  color: inherit;
  text-decoration: none;
  background: #fffdf6;
}
.item:hover,
.item:focus-visible {
  border-color: #e5343d;
  background: #fff4f0;
}
.bang {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #e5343d;
  color: #fff;
  font-weight: bold;
  text-align: center;
  line-height: 20px;
}
.body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.title {
  font-weight: bold;
}
.kind {
  font-weight: normal;
  font-size: 11px;
  color: #666;
  margin-left: 4px;
}
.meta,
.detail {
  font-size: 12px;
  color: #555;
}
.detail {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prio {
  background: #ffe08a;
  border-radius: 3px;
  padding: 0 3px;
  margin-right: 2px;
}
.empty {
  color: #666;
  margin: 0;
}
</style>

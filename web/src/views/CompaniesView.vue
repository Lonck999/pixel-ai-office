<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { CompanyStatus, ContainerState } from '@pixel-ai-office/shared'
import { useCompanyEvents } from '@/building/useCompanyEvents'
import CompanyUpgradeDialog from '@/components/CompanyUpgradeDialog.vue'
import { useCompaniesStore } from '@/stores/companies'
import { useUpgradeStore } from '@/stores/upgrade'

// 第一版的簡單公司清單（/companies）；像素大樓總覽在首頁（#67）
const store = useCompaniesStore()
// 部門分工升級（#89）：哪些公司有新版可升級、哪些可以還原
const upgrade = useUpgradeStore()
const upgradeTarget = ref<{ id: string; name: string } | null>(null)
// 即時更新：別的分頁、API 開／暫停／恢復／改優先／封存公司，表格馬上換掉那一筆（跟大樓總覽同一個 reducer）
const live = useCompanyEvents({
  onEvent: (e) => {
    store.applyEvent(e)
    upgrade.onCompanyEvent(e)
  },
  // 連上與重連時重抓清單（補上連線前、斷線期間的變化；較新的事件不會被舊清單蓋掉）
  onReady: () => {
    void store.load()
    void upgrade.load()
  },
})
const newName = ref('')
const newPriority = ref(false)

const statusText: Record<CompanyStatus, string> = {
  active: '營運中',
  paused: '暫停',
  archived: '已封存',
}

const containerText: Record<ContainerState, string> = {
  'not-created': '尚未建立',
  created: '已建立（未啟動）',
  running: '執行中',
  paused: '已凍結',
  restarting: '重新啟動中',
  exited: '已停止',
  removing: '刪除中',
  dead: '異常',
  missing: '不存在',
  disabled: 'Docker 已關閉',
  error: '錯誤',
}

async function submit(): Promise<void> {
  const name = newName.value.trim()
  if (!name) return
  const ok = await store.create({ name, priority: newPriority.value })
  if (ok) {
    newName.value = ''
    newPriority.value = false
  }
}

function confirmArchive(id: string, name: string): void {
  if (window.confirm(`確定要結束「${name}」嗎？公司會封存、資料保留、不再顯示。`)) {
    void store.act(id, 'archive')
  }
}

onMounted(() => {
  void store.load()
  void upgrade.load()
  live.connect()
})
</script>

<template>
  <main class="page">
    <h1>公司清單</h1>

    <form class="create" @submit.prevent="submit">
      <label>
        公司名稱
        <input v-model="newName" name="name" maxlength="60" placeholder="例如：零用金系統" />
      </label>
      <label class="check">
        <input v-model="newPriority" type="checkbox" name="priority" />
        優先（排隊時插隊）
      </label>
      <button type="submit" :disabled="!newName.trim() || store.busyId !== null">
        {{ store.busyId === '__new__' ? '開公司中…' : '開新公司' }}
      </button>
    </form>

    <p v-if="store.error" class="error" role="alert">{{ store.error }}</p>

    <div class="toolbar">
      <label class="check">
        <input v-model="store.includeArchived" type="checkbox" @change="store.load()" />
        顯示已封存
      </label>
      <button type="button" :disabled="store.loading" @click="store.load()">重新整理</button>
      <span class="sub" data-test="live">{{
        live.connected.value ? '即時更新中' : '即時更新未連線（可按重新整理）'
      }}</span>
    </div>

    <p v-if="store.loading && store.companies.length === 0">載入中…</p>
    <p v-else-if="store.companies.length === 0" class="empty">還沒有公司，先在上面開一家。</p>

    <table v-else class="list">
      <thead>
        <tr>
          <th>樓層</th>
          <th>公司</th>
          <th>狀態</th>
          <th>容器</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="c in store.companies" :key="c.id" :data-company="c.id">
          <td>{{ c.floor }}F</td>
          <td>
            {{ c.name }}
            <span v-if="c.priority" class="tag">優先</span>
            <div class="sub">{{ c.id }}</div>
            <a
              v-if="c.status !== 'archived'"
              class="office-link"
              :href="`/companies/${encodeURIComponent(c.id)}/office`"
              >看辦公室</a
            >
            <div v-if="c.status !== 'archived'" class="upgrade-row">
              <button
                v-if="upgrade.of(c.id)?.state === 'available'"
                type="button"
                class="upgrade-tag"
                data-testid="upgrade-available"
                @click="upgradeTarget = { id: c.id, name: c.name }"
              >
                有新版部門分工可升級
              </button>
              <button
                v-else-if="upgrade.of(c.id)?.rollbackAvailable"
                type="button"
                class="link"
                data-testid="upgrade-rollback-open"
                @click="upgradeTarget = { id: c.id, name: c.name }"
              >
                已升級（可還原）
              </button>
            </div>
          </td>
          <td>{{ statusText[c.status] }}</td>
          <td>
            {{ containerText[c.container.state] }}
            <div v-if="c.container.lastError" class="sub error">{{ c.container.lastError }}</div>
          </td>
          <td class="actions">
            <template v-if="c.status !== 'archived'">
              <button
                v-if="c.status === 'active'"
                type="button"
                :disabled="store.busyId !== null"
                @click="store.act(c.id, 'pause')"
              >
                暫停
              </button>
              <button
                v-else
                type="button"
                :disabled="store.busyId !== null"
                @click="store.act(c.id, 'resume')"
              >
                恢復
              </button>
              <button
                v-if="c.status === 'active' && c.container.state === 'error'"
                type="button"
                :disabled="store.busyId !== null"
                @click="store.act(c.id, 'resume')"
              >
                重試容器
              </button>
              <button
                type="button"
                class="danger"
                :disabled="store.busyId !== null"
                @click="confirmArchive(c.id, c.name)"
              >
                封存
              </button>
            </template>
            <span v-if="store.busyId === c.id">處理中…</span>
          </td>
        </tr>
      </tbody>
    </table>

    <CompanyUpgradeDialog
      v-if="upgradeTarget"
      :company-id="upgradeTarget.id"
      :company-name="upgradeTarget.name"
      @changed="upgrade.load()"
      @close="upgradeTarget = null"
    />
  </main>
</template>

<style scoped>
.page {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px 16px;
}
.create,
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: end;
  margin-bottom: 16px;
}
.create label {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.check {
  display: flex;
  align-items: center;
  gap: 4px;
}
.list {
  width: 100%;
  border-collapse: collapse;
}
.list th,
.list td {
  border-bottom: 1px solid #ddd;
  padding: 8px;
  text-align: left;
  vertical-align: top;
}
.actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.sub {
  font-size: 12px;
  color: #666;
  word-break: break-all;
}
.error {
  color: #b00020;
}
.tag {
  font-size: 12px;
  background: #ffe08a;
  border-radius: 4px;
  padding: 0 4px;
}
.danger {
  color: #b00020;
}
.empty {
  color: #666;
}
.upgrade-row {
  margin-top: 4px;
}
.upgrade-tag {
  font-size: 12px;
  background: #fff4d6;
  border: 1px solid #e6c36a;
  color: #6b4b00;
  border-radius: 4px;
  cursor: pointer;
}
.link {
  font-size: 12px;
  background: none;
  border: none;
  color: #1d5a7a;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
}
</style>

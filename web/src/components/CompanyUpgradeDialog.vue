<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { UpgradeBlockers, UpgradePreviewResponse } from '@pixel-ai-office/shared'
import { ApiError, previewUpgrade, rollbackCompany, upgradeCompany } from '@/api/companies'
import ModalDialog from '@/components/building/ModalDialog.vue'

/**
 * 部門分工升級預覽（#89）：新舊差異、你改過的地方（保留／保留不了）、為什麼現在不能升級；
 * 按「升級」換成新版（先備份），升級後可以按「還原」放回升級前的設定。
 */
const props = defineProps<{ companyId: string; companyName: string }>()
const emit = defineEmits<{ close: []; changed: [] }>()

const preview = ref<UpgradePreviewResponse | null>(null)
const loading = ref(true)
const busy = ref<'upgrade' | 'rollback' | null>(null)
const error = ref<string | null>(null)
/** 409 時後端回的擋下原因（比預覽時更新） */
const blockedNow = ref<UpgradeBlockers | null>(null)
const done = ref<string | null>(null)
const confirmRollback = ref(false)

const blockers = computed(() => blockedNow.value ?? preview.value?.blockers ?? null)
const canUpgrade = computed(
  () => preview.value?.state === 'available' && !!blockers.value?.ok && busy.value === null,
)
const preserved = computed(() => preview.value?.customisations.filter((c) => c.preserved) ?? [])

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    preview.value = await previewUpgrade(props.companyId)
    blockedNow.value = null
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err)
  if (err instanceof ApiError && err.status === 409 && err.details) {
    const d = err.details as Partial<UpgradeBlockers>
    if (Array.isArray(d.reasons)) blockedNow.value = d as UpgradeBlockers
  }
}

async function doUpgrade(): Promise<void> {
  busy.value = 'upgrade'
  error.value = null
  done.value = null
  try {
    const r = await upgradeCompany(props.companyId)
    done.value = r.changed
      ? `升級完成：現在有 ${r.agentsAfter} 個 agent（升級前的設定備份在 ${r.backupId}）。` +
        (r.notPreserved.length
          ? `有 ${r.notPreserved.length} 處你改過的地方沒辦法保留，見下面清單。`
          : '')
      : '已經是新版，沒有改任何東西。'
    emit('changed')
    await load()
  } catch (err) {
    fail(err)
  } finally {
    busy.value = null
  }
}

async function doRollback(): Promise<void> {
  busy.value = 'rollback'
  error.value = null
  done.value = null
  try {
    const r = await rollbackCompany(props.companyId)
    done.value = `已還原成升級前的設定（備份 ${r.backupId}，${r.agentsAfter} 個 agent）。`
    confirmRollback.value = false
    emit('changed')
    await load()
  } catch (err) {
    fail(err)
  } finally {
    busy.value = null
  }
}

onMounted(load)
</script>

<template>
  <ModalDialog
    :title="`部門分工升級：${companyName}`"
    label-id="upgrade-title"
    wide
    @close="emit('close')"
  >
    <div class="upgrade" data-testid="upgrade-dialog">
      <p v-if="loading" class="muted">讀取差異中…</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="done" class="done" role="status">{{ done }}</p>

      <template v-if="preview">
        <p class="state" :class="preview.state" data-testid="upgrade-state">
          <template v-if="preview.state === 'available'">
            有新版部門分工可升級：{{ preview.agentsBefore }} 個 agent →
            <b>{{ preview.agentsAfter }} 個</b>
          </template>
          <template v-else>已經是新版部門分工（{{ preview.agentsAfter }} 個 agent）</template>
        </p>

        <template v-if="preview.state === 'available'">
          <section>
            <h3>agent</h3>
            <ul class="diff">
              <li v-for="a in preview.agents.added" :key="`a-${a.id}`" class="add">
                ＋ {{ a.name }}（{{ a.departmentName }}，工具權限 {{ a.toolProfile }}）
              </li>
              <li v-for="a in preview.agents.removed" :key="`r-${a.id}`" class="del">
                － {{ a.name }}（{{ a.departmentName }}）
              </li>
              <li v-for="a in preview.agents.renamed" :key="`n-${a.id}`">
                改名：{{ a.from }} → {{ a.to }}
              </li>
              <li v-for="a in preview.agents.moved" :key="`m-${a.id}`">
                換部門：{{ a.name }}（{{ a.from }} → {{ a.to }}）
              </li>
            </ul>
          </section>

          <section>
            <h3>工具權限與交付格式</h3>
            <ul class="diff">
              <li v-if="preview.toolProfiles.added.length" class="add">
                新增權限設定：{{ preview.toolProfiles.added.join('、') }}
              </li>
              <li v-if="preview.toolProfiles.changed.length">
                內容改了：{{ preview.toolProfiles.changed.join('、') }}
              </li>
              <li v-if="preview.toolProfiles.removed.length" class="del">
                拿掉：{{ preview.toolProfiles.removed.join('、') }}
              </li>
              <li v-for="t in preview.toolProfiles.agents" :key="`t-${t.agentId}`">
                {{ t.agentName }}：{{ t.from }} → {{ t.to }}
              </li>
              <li v-if="preview.deliverableFormats.added.length" class="add">
                新增交付格式：{{ preview.deliverableFormats.added.join('、') }}
              </li>
            </ul>
          </section>

          <section>
            <h3>流程關卡</h3>
            <ul class="diff">
              <li v-for="g in preview.gates.removed" :key="`gr-${g}`" class="del">－ {{ g }}</li>
              <li v-for="g in preview.gates.added" :key="`ga-${g}`" class="add">＋ {{ g }}</li>
              <li v-for="f in preview.flows" :key="`f-${f.flowId}`">
                {{ f.flowName }}：
                <span v-if="f.addedNodes.length">新增 {{ f.addedNodes.join('、') }}；</span>
                <span v-if="f.removedNodes.length">拿掉 {{ f.removedNodes.join('、') }}；</span>
                <span v-if="f.changedNodes.length">改了 {{ f.changedNodes.join('、') }}</span>
              </li>
            </ul>
          </section>

          <section v-if="preview.seats.length">
            <h3>辦公室座位</h3>
            <ul class="diff">
              <li v-for="s in preview.seats" :key="`s-${s.departmentId}`">
                {{ s.departmentName }}：{{ s.agentsBefore }} 人／{{ s.seatsBefore }} 座位 →
                {{ s.agentsAfter }} 人／{{ s.seatsAfter }} 座位
              </li>
            </ul>
          </section>

          <section>
            <h3>你改過的地方</h3>
            <p v-if="!preview.customised" class="muted">沒有發現你自己改過的地方。</p>
            <ul v-else class="diff">
              <li v-for="c in preserved" :key="`p-${c.kind}-${c.target}`" class="keep">
                ✓ 保留：{{ c.detail }}
              </li>
              <li
                v-for="c in preview.conflicts"
                :key="`c-${c.kind}-${c.target}`"
                class="conflict"
                data-testid="upgrade-conflict"
              >
                ✗ 沒辦法保留：{{ c.detail }}——{{ c.reason }}
              </li>
            </ul>
          </section>
        </template>

        <section
          v-if="blockers && !blockers.ok && preview.state === 'available'"
          class="blocked"
          role="alert"
          data-testid="upgrade-blocked"
        >
          <h3>現在不能升級</h3>
          <ul>
            <li v-for="r in blockers.reasons" :key="r">{{ r }}</li>
          </ul>
          <p v-if="blockers.cases.length">
            <a :href="`/cases?company=${encodeURIComponent(companyId)}`">到案件頁處理 →</a>
          </p>
        </section>
        <p v-else-if="blockers && !blockers.ok" class="error" role="alert">
          {{ blockers.reasons.join('；') }}
        </p>

        <p class="note muted">
          升級前會把這家公司的設定整份備份，之後可以按「還原」放回去。停在舊流程才有的關卡（規劃書確認）的案件要先處理完，才能升級。
        </p>

        <div v-if="confirmRollback" class="confirm" role="alert">
          還原會把設定放回升級前的樣子（{{ preview.rollback.createdAt }} 的備份），確定嗎？
          <button
            type="button"
            class="danger"
            :disabled="busy !== null"
            data-testid="upgrade-rollback-confirm"
            @click="doRollback"
          >
            {{ busy === 'rollback' ? '還原中…' : '確定還原' }}
          </button>
          <button type="button" @click="confirmRollback = false">算了</button>
        </div>
      </template>

      <div class="actions">
        <button
          v-if="preview?.state === 'available'"
          type="button"
          class="primary"
          :disabled="!canUpgrade"
          data-testid="upgrade-confirm"
          @click="doUpgrade"
        >
          {{ busy === 'upgrade' ? '升級中…' : '升級' }}
        </button>
        <button
          v-if="preview?.rollback.available && !confirmRollback"
          type="button"
          :disabled="busy !== null"
          data-testid="upgrade-rollback"
          @click="confirmRollback = true"
        >
          還原
        </button>
        <button type="button" @click="load">重新檢查</button>
        <button type="button" @click="emit('close')">關閉</button>
      </div>
    </div>
  </ModalDialog>
</template>

<style scoped>
.upgrade {
  font-size: 14px;
}
section {
  margin: 10px 0;
}
h3 {
  font-size: 15px;
  margin: 0 0 4px;
}
.diff {
  margin: 0;
  padding-left: 18px;
}
.add {
  color: #1d7a34;
}
.del {
  color: #a12a22;
}
.keep {
  color: #1d5a7a;
}
.conflict {
  color: #8a4b00;
}
.state {
  font-weight: 600;
  padding: 6px 10px;
  border-radius: 6px;
  background: #eef6ff;
}
.state.available {
  background: #fff4d6;
  color: #6b4b00;
}
.blocked {
  background: #fde2e1;
  border: 1px solid #e3a19c;
  border-radius: 6px;
  padding: 6px 10px;
  color: #6b1f1f;
}
.blocked ul {
  margin: 0;
  padding-left: 18px;
}
.done {
  background: #dff5e3;
  color: #1d5a2c;
  padding: 6px 10px;
  border-radius: 6px;
}
.confirm {
  background: #fff4d6;
  padding: 6px 10px;
  border-radius: 6px;
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 12px;
  flex-wrap: wrap;
}
.muted {
  color: #666;
}
.note {
  font-size: 12px;
}
.error {
  color: #b00020;
}
.primary {
  font-weight: 600;
}
.danger {
  color: #b00020;
}
</style>

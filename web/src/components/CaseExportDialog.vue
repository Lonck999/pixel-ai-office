<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type {
  ExportBlockedDetails,
  ExportListResponse,
  ExportManifest,
  SecretFinding,
  SecretRule,
} from '@pixel-ai-office/shared'
import { createExport, exportDownloadUrl, listExports } from '@/api/caseExports'
import { ApiError } from '@/api/companies'
import ModalDialog from '@/components/building/ModalDialog.vue'

/**
 * 匯出成品（看板 #93）：把公司工作區 main 現在的內容打包成 zip 與 git bundle（含歷史），
 * 列出留著的匯出（commit、時間、大小、下載連結）、「還沒完成的版本」警告、被機密掃描擋下的原因。
 */
const props = defineProps<{ caseId: string; caseTitle: string }>()
const emit = defineEmits<{ close: [] }>()

const data = ref<ExportListResponse | null>(null)
const loading = ref(true)
const busy = ref(false)
const error = ref<string | null>(null)
const done = ref<string | null>(null)
/** 這次按匯出被機密掃描擋下的清單 */
const blocked = ref<ExportBlockedDetails | null>(null)

const ruleText: Record<SecretRule, string> = {
  'claude-token': 'Claude 的 token／API key',
  'telegram-bot-token': 'Telegram 機器人 token',
  'private-key': '私鑰',
  'secret-assignment': '像 XXX_TOKEN=、XXX_SECRET= 的設定值',
  'env-file': '.env 檔',
  'credential-file': '憑證或金鑰檔',
}

/** 要顯示的擋下清單：這次按的結果優先，不然是上次沒做成的（例如結案自動匯出） */
const findings = computed<SecretFinding[]>(() => {
  if (blocked.value) return blocked.value.findings
  const f = data.value?.lastFailure
  return f?.code === 'EXPORT_BLOCKED_SECRETS' ? f.findings : []
})
const otherFailure = computed(() => {
  const f = data.value?.lastFailure
  return f && f.code !== 'EXPORT_BLOCKED_SECRETS' && !error.value ? f : null
})

function time(iso: string): string {
  return new Date(iso).toLocaleString('zh-TW', { hour12: false })
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function load(): Promise<void> {
  loading.value = true
  try {
    data.value = await listExports(props.caseId)
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

async function doExport(): Promise<void> {
  busy.value = true
  error.value = null
  done.value = null
  blocked.value = null
  try {
    const m: ExportManifest = await createExport(props.caseId)
    done.value = `匯出完成：main 的 ${m.commit.slice(0, 7)}（${m.fileCount} 個檔案、${m.commitCount} 個 commit）。`
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
    if (err instanceof ApiError && err.code === 'EXPORT_BLOCKED_SECRETS' && err.details) {
      const d = err.details as Partial<ExportBlockedDetails>
      if (Array.isArray(d.findings)) {
        blocked.value = { findings: d.findings, truncated: d.truncated === true }
      }
    }
  } finally {
    busy.value = false
    await load()
  }
}

onMounted(load)
</script>

<template>
  <ModalDialog
    :title="`匯出成品：${caseTitle}`"
    label-id="export-title"
    wide
    @close="emit('close')"
  >
    <div class="export" data-testid="export-dialog">
      <p class="muted">
        把公司工作區
        <code>main</code> 現在的內容打包兩份，存在主機的資料目錄（公司容器之後刪掉也還在）：
        <b>zip</b> 是程式碼的檔案，<b>git bundle</b> 連 commit 歷史一起（<code
          >git clone 檔名.bundle</code
        >
        就能還原成倉庫）。每個案件留最新 {{ data?.keepLatest ?? 5 }} 份。
      </p>

      <p v-if="loading && !data" class="muted">讀取中…</p>
      <p v-if="data?.partialNow" class="warn" role="status" data-testid="export-partial-now">
        這個案件還沒結案（也還沒到等你點頭結案）：現在匯出的是<b>還沒完成的版本</b>，沒合併進 main
        的工作分支不會包進去。
      </p>
      <p v-if="done" class="done" role="status" data-testid="export-done">{{ done }}</p>
      <!-- 被機密掃描擋下時原因寫在下面的紅框，不重複顯示 -->
      <p v-if="error && !blocked" class="error" role="alert" data-testid="export-error">
        {{ error }}
      </p>
      <p v-if="otherFailure" class="error" role="alert" data-testid="export-last-failure">
        上次{{ otherFailure.trigger === 'auto-close' ? '結案自動' : '' }}匯出沒做成（{{
          time(otherFailure.at)
        }}）：{{ otherFailure.message }}
      </p>

      <section v-if="findings.length" class="blocked" role="alert" data-testid="export-blocked">
        <h3>機密掃描擋下匯出（沒有產生任何檔案）</h3>
        <p v-if="!blocked && data?.lastFailure">
          {{ data.lastFailure.trigger === 'auto-close' ? '結案時的自動匯出' : '上次匯出' }}（{{
            time(data.lastFailure.at)
          }}）被擋下。
        </p>
        <p>
          下面的檔案看起來有 token、金鑰或
          .env。請把它們從倉庫拿掉（「只在歷史裡」的要連歷史一起清）再匯出。這裡只列檔案與規則，不顯示內容。
        </p>
        <ul>
          <li v-for="f in findings" :key="`${f.rule}-${f.path}`" data-testid="export-finding">
            <code>{{ f.path }}</code
            >：{{ ruleText[f.rule] ?? f.rule }}
            <span class="where"
              >（{{
                f.where === 'tree'
                  ? 'main 現在的內容'
                  : `只在歷史裡${f.commit ? `，commit ${f.commit}` : ''}`
              }}）</span
            >
          </li>
        </ul>
        <p v-if="blocked?.truncated">還有更多，只列出前 {{ findings.length }} 筆。</p>
      </section>

      <h3>留著的匯出</h3>
      <p v-if="data && data.exports.length === 0" class="muted" data-testid="export-empty">
        還沒有匯出過。
      </p>
      <table v-else-if="data" data-testid="export-list">
        <thead>
          <tr>
            <th>時間</th>
            <th>commit</th>
            <th>內容</th>
            <th>下載</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in data.exports" :key="m.id" data-testid="export-row">
            <td>
              {{ time(m.createdAt) }}
              <div class="muted">
                {{ m.trigger === 'auto-close' ? '結案時自動匯出' : '手動匯出' }}
              </div>
            </td>
            <td>
              <code :title="m.commit">{{ m.commit.slice(0, 7) }}</code>
            </td>
            <td>
              {{ m.fileCount }} 個檔案、{{ m.commitCount }} 個 commit
              <div v-if="m.partial" class="warn small" data-testid="export-partial">
                還沒完成的版本（當時案件還沒結案）
              </div>
              <div
                v-if="m.unmergedBranches.length"
                class="warn small"
                data-testid="export-unmerged"
              >
                沒合併進 main、沒包進去的工作分支：{{ m.unmergedBranches.join('、') }}
              </div>
            </td>
            <td class="links">
              <a
                :href="exportDownloadUrl(m.caseId, m.id, 'zip')"
                :download="m.artifacts.zip.downloadName"
                :title="`sha256 ${m.artifacts.zip.sha256}`"
                data-testid="export-download-zip"
                >zip（{{ size(m.artifacts.zip.size) }}）</a
              >
              <a
                :href="exportDownloadUrl(m.caseId, m.id, 'bundle')"
                :download="m.artifacts.bundle.downloadName"
                :title="`sha256 ${m.artifacts.bundle.sha256}`"
                data-testid="export-download-bundle"
                >git bundle（{{ size(m.artifacts.bundle.size) }}）</a
              >
            </td>
          </tr>
        </tbody>
      </table>

      <div class="actions">
        <button
          type="button"
          class="primary"
          :disabled="busy || !data"
          data-testid="export-create"
          @click="doExport"
        >
          {{ busy ? '匯出中…' : data?.partialNow ? '匯出目前的版本' : '現在匯出' }}
        </button>
        <button type="button" :disabled="busy" @click="load">重新整理</button>
        <button type="button" @click="emit('close')">關閉</button>
      </div>
    </div>
  </ModalDialog>
</template>

<style scoped>
.export {
  font-size: 14px;
}
h3 {
  font-size: 15px;
  margin: 12px 0 4px;
}
table {
  border-collapse: collapse;
  width: 100%;
}
th,
td {
  border: 1px solid #ddd;
  padding: 4px 6px;
  text-align: left;
  font-size: 13px;
  vertical-align: top;
}
.links a {
  display: block;
  white-space: nowrap;
}
.warn {
  background: #fff4d6;
  color: #6b4b00;
  padding: 6px 10px;
  border-radius: 6px;
}
.warn.small {
  padding: 2px 6px;
  margin-top: 3px;
  font-size: 12px;
}
.blocked {
  background: #fde2e1;
  border: 1px solid #e3a19c;
  border-radius: 6px;
  padding: 6px 10px;
  color: #6b1f1f;
  margin: 8px 0;
}
.blocked h3 {
  margin-top: 0;
}
.blocked ul {
  margin: 0;
  padding-left: 18px;
}
.blocked p {
  margin: 4px 0;
}
.where {
  color: #8a4b4b;
}
.done {
  background: #dff5e3;
  color: #1d5a2c;
  padding: 6px 10px;
  border-radius: 6px;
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
.error {
  color: #b00;
}
code {
  background: #f1eee4;
  padding: 0 3px;
  border-radius: 3px;
}
</style>

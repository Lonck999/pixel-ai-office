<script setup lang="ts">
import { ref, watch } from 'vue'
import type {
  CasePullRequest,
  CompanySource,
  PrPreviewResponse,
  SecretFinding,
} from '@pixel-ai-office/shared'
import { ApiError } from '@/api/companies'
import * as api from '@/api/github'

/**
 * 案件頁的「開 PR 推回 GitHub」（看板 #100）：只有從 GitHub 匯入的公司才有。
 * 先看預覽（會推哪些 commit、哪些檔案、機密掃描結果），再按確定才推——平台不會自己推。
 */
const props = defineProps<{
  caseId: string
  /** 這家公司匯入的來源 */
  source: CompanySource
  /** 案件上記的 PR（沒推過是 null） */
  pullRequest: CasePullRequest | null
}>()
const emit = defineEmits<{ changed: [] }>()

const preview = ref<PrPreviewResponse | null>(null)
const loading = ref(false)
const pushing = ref(false)
const allowPartial = ref(false)
// #103：平台自己的文件預設不推進來源倉庫；勾了才一起推
const includeDocs = ref(false)
const error = ref<string | null>(null)
const findings = ref<SecretFinding[]>([])
const done = ref<string | null>(null)

const RULE_TEXT: Record<string, string> = {
  'claude-token': 'Claude 的 token／API key',
  'telegram-bot-token': 'Telegram bot token',
  'private-key': '私鑰',
  'secret-assignment': '像密碼或金鑰的設定值',
  'env-file': '.env 檔',
  'credential-file': '憑證或金鑰檔',
}

async function open(): Promise<void> {
  loading.value = true
  error.value = null
  findings.value = []
  done.value = null
  try {
    preview.value = await api.getPrPreview(props.caseId)
    allowPartial.value = false
    includeDocs.value = props.pullRequest?.includePlatformDocs === true
  } catch (err) {
    preview.value = null
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

async function push(): Promise<void> {
  if (!preview.value) return
  pushing.value = true
  error.value = null
  findings.value = []
  try {
    const r = await api.pushPr(
      props.caseId,
      preview.value.partial && allowPartial.value,
      includeDocs.value,
    )
    done.value = r.created
      ? `PR 開好了${r.pushed ? '' : '（分支已經是最新的）'}`
      : r.pushed
        ? '新的 commit 推上去了，沿用原本的 PR'
        : '遠端已經是最新的，沒有新的 commit 要推'
    preview.value = null
    emit('changed')
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
    if (err instanceof ApiError && err.code === 'PR_BLOCKED_SECRETS') {
      findings.value = (err.details as { findings?: SecretFinding[] } | undefined)?.findings ?? []
    }
    // 分支可能已經推上去了（PR 沒開成）：讓案件頁重抓
    emit('changed')
  } finally {
    pushing.value = false
  }
}

// 換案件就收起來
watch(
  () => props.caseId,
  () => {
    preview.value = null
    error.value = null
    findings.value = []
    done.value = null
  },
)
</script>

<template>
  <section class="pr" data-test="pr-panel">
    <h3>推回 GitHub</h3>
    <p class="sub">
      來源：{{ source.repo }} 的分支 <code>{{ source.baseBranch }}</code
      >（匯入時 <code>{{ source.baseCommit.slice(0, 7) }}</code
      >）。平台只會開一個新分支推上去再開 PR，不會動 <code>{{ source.baseBranch }}</code
      >、不會強制推。
    </p>
    <p v-if="pullRequest" class="sub" data-test="pr-rename-hint">
      要改 PR 的名稱，請在 GitHub 上<strong>改 PR 的標題</strong>；<strong
        >不要改分支 <code>{{ pullRequest.branch }}</code> 的名稱</strong
      >——GitHub 會把這個 PR 關掉（它的做法是刪掉舊分支、開一個新分支），平台之後再推也對不上。
    </p>
    <p v-if="pullRequest" class="state" data-test="pr-state">
      <template v-if="pullRequest.url">
        PR：<a
          :href="pullRequest.url"
          target="_blank"
          rel="noopener noreferrer"
          data-test="pr-url"
          >{{ pullRequest.url }}</a
        >
      </template>
      <template v-else>分支已經推上去了，但 PR 還沒開成（再按一次會補開）</template>
      <br />
      分支 <code>{{ pullRequest.branch }}</code> → <code>{{ pullRequest.baseBranch }}</code
      >，commit <code>{{ pullRequest.commit.slice(0, 7) }}</code
      >，推了 {{ pullRequest.pushes }} 次，最近一次
      {{ pullRequest.pushedAt.slice(0, 16).replace('T', ' ') }}
      <span v-if="(pullRequest.excludedFiles ?? 0) > 0" data-test="pr-excluded"
        >；平台自己的文件 {{ pullRequest.excludedFiles }} 個沒有推</span
      >
      <span v-if="pullRequest.partial" class="warn">（推的時候案件還沒完成）</span>
    </p>
    <p v-else class="state" data-test="pr-state">還沒有推過。</p>

    <button type="button" data-test="pr-open" :disabled="loading || pushing" @click="open">
      {{ loading ? '讀取中…' : pullRequest ? '再推一次（看會推什麼）' : '開 PR 推回 GitHub' }}
    </button>
    <p v-if="done" class="ok" role="status" data-test="pr-done">{{ done }}</p>
    <p v-if="error" class="error" role="alert" data-test="pr-error">{{ error }}</p>
    <ul v-if="findings.length > 0" class="findings" data-test="pr-findings">
      <li v-for="f in findings" :key="`${f.rule}-${f.path}`">
        <code>{{ f.path }}</code
        >：{{ RULE_TEXT[f.rule] ?? f.rule }}<span v-if="f.commit">（commit {{ f.commit }}）</span>
      </li>
    </ul>

    <div v-if="preview" class="preview" data-test="pr-preview">
      <p>
        會推到新分支 <code>{{ preview.branch }}</code
        >（{{ preview.commits.length }}{{ preview.commitsTruncated ? '+' : '' }} 個新的 commit、{{
          preview.files.length
        }}{{ preview.filesTruncated ? '+' : '' }} 個檔案有改動），然後對
        <code>{{ preview.baseBranch }}</code> 開 PR。
      </p>
      <p v-if="preview.partial" class="warn" data-test="pr-partial">
        這個案件還沒結案（也不是等你點頭結案）：現在推的是<strong>還沒完成的版本</strong>，PR
        會標出來。
        <label>
          <input v-model="allowPartial" type="checkbox" data-test="pr-allow-partial" />
          還沒完成也要推
        </label>
      </p>
      <p v-if="preview.reason" class="error" data-test="pr-reason">{{ preview.reason }}</p>
      <ul v-if="preview.secretFindings.length > 0" class="findings">
        <li v-for="f in preview.secretFindings" :key="`${f.rule}-${f.path}`">
          <code>{{ f.path }}</code
          >：{{ RULE_TEXT[f.rule] ?? f.rule }}<span v-if="f.commit">（commit {{ f.commit }}）</span>
        </li>
      </ul>
      <div class="docs" data-test="pr-platform-docs">
        <template v-if="(preview.platformDocs ?? []).length > 0">
          <p>
            <strong
              >平台自己的文件（{{ preview.platformDocs.length
              }}{{ preview.platformDocsTruncated ? '+' : '' }} 個）預設不會推進你的倉庫</strong
            >：需求、架構、排程、交接、驗證報告這些是平台做事用的，留在平台的公司工作區。{{
              includeDocs ? '你勾了一起推，下面這些會出現在 PR 裡：' : '下面這些不會出現在 PR 裡：'
            }}
          </p>
          <ul class="files" data-test="pr-platform-docs-list">
            <li v-for="d in preview.platformDocs" :key="d">{{ d }}</li>
          </ul>
          <label>
            <input v-model="includeDocs" type="checkbox" data-test="pr-include-docs" />
            連平台文件一起推
          </label>
          <p class="sub">
            做法：平台在推上去的分支最後多做一個「拿掉這些檔案」的
            commit（不改寫任何已經推上去的東西、不碰匯入時就有的檔案）。分支的歷史裡看得到它們被加入又拿掉；要歷史也乾淨，合併
            PR 時選 squash。
          </p>
        </template>
        <p v-else class="sub">這次沒有平台自己的文件要留下（都是專案的檔案）。</p>
      </div>
      <details open>
        <summary>commit（新的在前）</summary>
        <ul class="commits">
          <li v-for="c in preview.commits" :key="c.commit">
            <code>{{ c.commit.slice(0, 7) }}</code> {{ c.subject }}
            <span class="sub">— {{ c.author }}</span>
          </li>
        </ul>
      </details>
      <details>
        <summary>改動的檔案</summary>
        <ul class="files">
          <li v-for="f in preview.files" :key="f.path">
            <code>{{ f.status }}</code> {{ f.path }}
          </li>
        </ul>
      </details>
      <div class="row">
        <button
          type="button"
          data-test="pr-push"
          :disabled="pushing || !preview.canPush || (preview.partial && !allowPartial)"
          @click="push"
        >
          {{ pushing ? '推送中…' : '確定推回並開 PR' }}
        </button>
        <button type="button" :disabled="pushing" @click="preview = null">先不要</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.pr {
  margin: 0.75rem 0;
  padding: 0.6rem 0.8rem;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #f8fafc;
}
.pr h3 {
  margin: 0 0 0.3rem;
  font-size: 1rem;
}
.sub {
  color: #475569;
  font-size: 0.85rem;
}
.state {
  margin: 0.4rem 0;
}
.preview {
  margin-top: 0.6rem;
  padding-top: 0.6rem;
  border-top: 1px dashed #cbd5e1;
}
.commits,
.files,
.findings {
  margin: 0.3rem 0;
  padding-left: 1.2rem;
  max-height: 14rem;
  overflow: auto;
}
.docs {
  margin: 0.5rem 0;
  padding: 0.4rem 0.6rem;
  border-left: 3px solid #94a3b8;
  background: #f1f5f9;
}
.docs p {
  margin: 0.2rem 0;
}
.row {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.5rem;
}
.warn {
  color: #92400e;
}
.error {
  color: #b91c1c;
}
.ok {
  color: #166534;
}
code {
  background: #e2e8f0;
  padding: 0 0.25rem;
  border-radius: 3px;
}
</style>

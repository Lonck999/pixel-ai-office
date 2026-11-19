<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { SKILL_STATUS_NAMES } from '@pixel-ai-office/shared'
import type { SkillRecord, SkillSummary, SkillVersion } from '@pixel-ai-office/shared'
import * as api from '@/api/library'
import { safeHtml } from '@/lib/safeHtml'

// 共用技能庫（#69）：所有公司共用；外來技能過了審查與驗證後在這裡點頭（也會出現在待你處理清單）
const skills = ref<SkillSummary[]>([])
const mount = ref<{ target: string; enabled: boolean } | null>(null)
const selected = ref<SkillRecord | null>(null)
const versionHtml = ref<Record<string, string>>({})
const openVersion = ref<string | null>(null)
const comment = ref('')
const error = ref<string | null>(null)
const message = ref<string | null>(null)

const awaiting = computed(() =>
  selected.value?.versions.find((v) => v.status === 'awaiting_approval'),
)

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err)
}

async function load(): Promise<void> {
  // 版本內容在放進技能庫時會加上審查紀錄：重新整理就重新抓
  versionHtml.value = {}
  try {
    const r = await api.listSkills()
    skills.value = r.skills
    mount.value = r.mount
    if (selected.value) await select(selected.value.id)
  } catch (err) {
    fail(err)
  }
}

async function select(id: string): Promise<void> {
  try {
    selected.value = (await api.getSkill(id)).skill
    openVersion.value = selected.value.publishedVersion ?? selected.value.latestVersion
    await showVersion(openVersion.value)
  } catch (err) {
    fail(err)
  }
}

async function showVersion(v: string): Promise<void> {
  if (!selected.value) return
  openVersion.value = v
  if (!versionHtml.value[`${selected.value.id}@${v}`]) {
    const r = await api.getSkillVersion(selected.value.id, v)
    versionHtml.value[`${selected.value.id}@${v}`] = safeHtml(r.html)
  }
}

async function decide(approve: boolean): Promise<void> {
  if (!selected.value) return
  error.value = null
  try {
    if (approve) await api.approveSkill(selected.value.id, comment.value)
    else await api.rejectSkill(selected.value.id, comment.value)
    message.value = approve ? '已同意，技能放進共用技能庫' : '已不同意，技能不放進技能庫'
    comment.value = ''
    await load()
  } catch (err) {
    fail(err)
  }
}

function stage(a: SkillVersion['approvals'][number]): string {
  return { review: '審查', verification: '驗證', user: '使用者' }[a.stage]
}

onMounted(load)
</script>

<template>
  <main class="page">
    <h1>共用技能庫</h1>
    <p class="sub">
      所有公司共用的做事方法。技能部門交出的技能都要通過審查與驗證才放進來；從外面找來的還要你點頭。
      已放進技能庫的技能以<strong>唯讀</strong>方式掛進每家公司的容器：
      <code>{{ mount?.target ?? '/opt/skills' }}</code>
      <span v-if="mount && !mount.enabled">（目前沒有掛載：PAO_SKILLS_MOUNT=false）</span>
    </p>
    <p v-if="error" class="error" data-test="error">{{ error }}</p>
    <p v-if="message" class="ok">{{ message }}</p>
    <button type="button" @click="load">重新整理</button>

    <table data-test="skills">
      <thead>
        <tr>
          <th>技能</th>
          <th>來源</th>
          <th>狀態</th>
          <th>技能庫裡的版本</th>
          <th>最新版本</th>
          <th>誰做的</th>
          <th>容器裡的位置</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="s in skills"
          :key="s.id"
          :class="{ sel: selected?.id === s.id }"
          data-test="skill-row"
          @click="select(s.id)"
        >
          <td>
            <strong>{{ s.name }}</strong> <code>{{ s.id }}</code>
          </td>
          <td>{{ s.origin === 'external' ? '外來' : '自己寫的' }}</td>
          <td :class="`st-${s.status}`">{{ SKILL_STATUS_NAMES[s.status] }}</td>
          <td>{{ s.publishedVersion ?? '—' }}</td>
          <td>{{ s.latestVersion }}（共 {{ s.versionCount }} 版）</td>
          <td>{{ s.createdBy.companyId }}／{{ s.createdBy.departmentId }}</td>
          <td>
            <code v-if="s.containerPath">{{ s.containerPath }}</code
            ><span v-else>—</span>
          </td>
        </tr>
        <tr v-if="skills.length === 0">
          <td colspan="7">（還沒有技能）</td>
        </tr>
      </tbody>
    </table>

    <section v-if="selected" class="panel" data-test="skill-detail">
      <h2>
        {{ selected.name }} <code>{{ selected.id }}</code>
      </h2>
      <p>
        {{ selected.origin === 'external' ? '外來技能' : '自己寫的技能' }}；來源：
        <a
          v-if="selected.sourceUrl"
          :href="selected.sourceUrl"
          target="_blank"
          rel="noopener noreferrer nofollow"
          >{{ selected.sourceUrl }}</a
        ><span v-else>—</span>；授權：{{ selected.license ?? '授權不明' }}
      </p>
      <p>什麼時候用：{{ selected.whenToUse }}</p>

      <div v-if="awaiting" class="approve" data-test="approve-box">
        <strong>外來技能 v{{ awaiting.version }} 已通過審查與驗證，等你點頭</strong>
        <div class="row">
          <input v-model="comment" size="40" placeholder="意見（可不寫）" />
          <button type="button" data-test="approve" @click="decide(true)">同意，放進技能庫</button>
          <button type="button" data-test="reject" @click="decide(false)">不同意</button>
        </div>
      </div>

      <h3>版本</h3>
      <table data-test="versions">
        <thead>
          <tr>
            <th>版本</th>
            <th>狀態</th>
            <th>建立</th>
            <th>審查／驗證／點頭紀錄</th>
            <th>沒通過的原因</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="v in [...selected.versions].reverse()"
            :key="v.version"
            :class="{ sel: openVersion === v.version }"
            data-test="version-row"
            @click="showVersion(v.version)"
          >
            <td>{{ v.version }}</td>
            <td :class="`st-${v.status}`">{{ SKILL_STATUS_NAMES[v.status] }}</td>
            <td>
              {{ v.createdAt.slice(0, 16).replace('T', ' ') }}<br />{{ v.createdBy.companyId }}／{{
                v.createdBy.caseId
              }}
            </td>
            <td>
              <div v-for="(a, i) in v.approvals" :key="i">
                {{ stage(a) }}：{{ a.decision === 'pass' ? '通過' : '不過' }}
                <span class="sub">{{ a.at.slice(0, 16).replace('T', ' ') }}</span>
              </div>
            </td>
            <td>{{ v.rejectedReason ?? '' }}</td>
          </tr>
        </tbody>
      </table>
      <h3 v-if="openVersion">SKILL.md（v{{ openVersion }}）</h3>
      <!-- eslint-disable-next-line vue/no-v-html -- 後端轉好並跳脫、前端再用 DOMPurify 過濾 -->
      <article
        class="md"
        data-test="skill-md"
        v-html="versionHtml[`${selected.id}@${openVersion}`] ?? ''"
      />
    </section>
  </main>
</template>

<style scoped>
.page {
  padding: 16px;
  max-width: 1200px;
}
.sub {
  color: #666;
}
.panel {
  border: 1px solid #ddd;
  padding: 12px;
  margin: 12px 0;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-top: 6px;
}
table {
  border-collapse: collapse;
  margin-top: 8px;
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
tbody tr {
  cursor: pointer;
}
tr.sel {
  background: #eef;
}
.approve {
  background: #fff8e1;
  border: 1px solid #f0c36d;
  padding: 8px;
  margin: 8px 0;
}
.md {
  border: 1px solid #eee;
  padding: 8px 12px;
  background: #fcfcfc;
}
.st-published {
  color: #1a7f37;
  font-weight: bold;
}
.st-awaiting_approval {
  color: #b35900;
  font-weight: bold;
}
.st-rejected {
  color: #c00;
}
.error {
  color: #c00;
}
.ok {
  color: #1a7f37;
}
</style>

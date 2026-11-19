import { createRouter, createWebHistory } from 'vue-router'
import BuildingView from '@/views/BuildingView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    // 大樓總覽（#67）：首頁。一層一家公司、窗戶亮燈、驚嘆號；?pack=<id> 換素材包
    { path: '/', name: 'building', component: BuildingView },
    // 公司清單（#62 的簡單表格，保留）
    {
      path: '/companies',
      name: 'companies',
      component: () => import('@/views/CompaniesView.vue'),
    },
    // agent 狀態除錯頁（#63）
    { path: '/agents', name: 'agents', component: () => import('@/views/AgentsView.vue') },
    // 案件除錯頁（#64）：開案、時間軸、回答問題、確認規劃、結案
    { path: '/cases', name: 'cases', component: () => import('@/views/CasesView.vue') },
    // 技能庫、文件、紀錄、用量（#69）
    { path: '/skills', name: 'skills', component: () => import('@/views/SkillsView.vue') },
    { path: '/docs', name: 'docs-pick', component: () => import('@/views/DocsView.vue') },
    {
      path: '/companies/:id/docs',
      name: 'company-docs',
      component: () => import('@/views/DocsView.vue'),
    },
    { path: '/records', name: 'records', component: () => import('@/views/RecordsView.vue') },
    { path: '/usage', name: 'usage', component: () => import('@/views/UsageView.vue') },
    // 單層辦公室畫面（#66）：?demo=30 示範模式、?stats=1 顯示幀時間、?pack=<id> 換素材包
    {
      path: '/companies/:id/office',
      name: 'office',
      component: () => import('@/views/OfficeView.vue'),
    },
  ],
})

export default router

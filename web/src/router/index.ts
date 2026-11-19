import { createRouter, createWebHistory } from 'vue-router'
import CompaniesView from '@/views/CompaniesView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'companies', component: CompaniesView },
    // agent 狀態除錯頁（#63）
    { path: '/agents', name: 'agents', component: () => import('@/views/AgentsView.vue') },
    // 案件除錯頁（#64）：開案、時間軸、回答問題、確認規劃、結案
    { path: '/cases', name: 'cases', component: () => import('@/views/CasesView.vue') },
    // 單層辦公室畫面（#66）：?demo=30 示範模式、?stats=1 顯示幀時間、?pack=<id> 換素材包
    {
      path: '/companies/:id/office',
      name: 'office',
      component: () => import('@/views/OfficeView.vue'),
    },
  ],
})

export default router

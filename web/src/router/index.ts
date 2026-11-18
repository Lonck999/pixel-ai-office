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
  ],
})

export default router

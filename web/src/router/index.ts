import { createRouter, createWebHistory } from 'vue-router'
import CompaniesView from '@/views/CompaniesView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'companies', component: CompaniesView },
    // agent 狀態除錯頁（#63）
    { path: '/agents', name: 'agents', component: () => import('@/views/AgentsView.vue') },
  ],
})

export default router

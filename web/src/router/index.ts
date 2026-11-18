import { createRouter, createWebHistory } from 'vue-router'
import CompaniesView from '@/views/CompaniesView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [{ path: '/', name: 'companies', component: CompaniesView }],
})

export default router

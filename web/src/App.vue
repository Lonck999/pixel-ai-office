<script setup lang="ts">
import { RouterLink, RouterView } from 'vue-router'
</script>

<template>
  <header class="app-header">
    <strong>像素辦公室 AI 工作平台</strong>
    <nav>
      <RouterLink to="/">大樓總覽</RouterLink>
      <RouterLink to="/companies">公司清單</RouterLink>
      <RouterLink to="/agents">agent 狀態（除錯）</RouterLink>
      <RouterLink to="/cases">案件（除錯）</RouterLink>
    </nav>
  </header>
  <RouterView />
</template>

<style scoped>
.app-header {
  display: flex;
  gap: 24px;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid #ddd;
}
nav {
  display: flex;
  gap: 12px;
}
nav a.router-link-exact-active {
  font-weight: bold;
}
</style>

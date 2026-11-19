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
      <RouterLink to="/skills">技能庫</RouterLink>
      <RouterLink to="/docs">文件</RouterLink>
      <RouterLink to="/records">工作紀錄</RouterLink>
      <RouterLink to="/usage">用量與費用</RouterLink>
    </nav>
  </header>
  <RouterView />
</template>

<style scoped>
.app-header {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid #ddd;
}
nav {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}
/* 手機上連結換行時不要把一個詞拆成直排 */
nav a {
  white-space: nowrap;
}
nav a.router-link-exact-active {
  font-weight: bold;
}
</style>

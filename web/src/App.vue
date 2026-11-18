<script setup lang="ts">
import { RouterView } from 'vue-router'
</script>

<template>
  <header class="app-header">像素辦公室 AI 工作平台</header>
  <RouterView />
</template>

<style scoped>
.app-header {
  padding: 12px 16px;
  font-weight: bold;
  border-bottom: 1px solid #ddd;
}
</style>

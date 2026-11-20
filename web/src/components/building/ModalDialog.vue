<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'

/**
 * 簡單的對話框（role="dialog"、aria-modal）：開啟時焦點移到第一個輸入框或按鈕、
 * Tab 在框內循環、Esc 或點背景關閉、關閉後焦點回到原本的按鈕。
 */
defineProps<{
  title: string
  labelId: string
  /** 寬版（內容多的對話框，例如升級預覽） */ wide?: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const box = ref<HTMLDivElement | null>(null)
let returnFocus: HTMLElement | null = null

function focusables(): HTMLElement[] {
  return [
    ...(box.value?.querySelectorAll<HTMLElement>(
      'input, button, select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
    ) ?? []),
  ].filter((el) => !el.hasAttribute('disabled'))
}

function onKey(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    ev.preventDefault()
    emit('close')
    return
  }
  if (ev.key !== 'Tab') return
  const list = focusables()
  if (!list.length) return
  const first = list[0]!
  const last = list[list.length - 1]!
  if (ev.shiftKey && document.activeElement === first) {
    ev.preventDefault()
    last.focus()
  } else if (!ev.shiftKey && document.activeElement === last) {
    ev.preventDefault()
    first.focus()
  }
}

onMounted(async () => {
  returnFocus = document.activeElement as HTMLElement | null
  await nextTick()
  const first = box.value?.querySelector<HTMLElement>('input, textarea, select') ?? focusables()[0]
  first?.focus()
})

onUnmounted(() => {
  returnFocus?.focus?.()
})
</script>

<template>
  <div class="backdrop" @click.self="emit('close')">
    <div
      ref="box"
      class="dialog"
      :class="{ wide }"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="labelId"
      @keydown="onKey"
    >
      <h2 :id="labelId">{{ title }}</h2>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(20, 22, 34, 0.55);
  display: grid;
  place-items: center;
  padding: 16px;
}
.dialog {
  background: #fffdf6;
  border: 3px solid #4a4e69;
  border-radius: 8px;
  padding: 16px 18px;
  width: min(420px, 100%);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
}
.dialog.wide {
  width: min(760px, 100%);
  max-height: calc(100vh - 32px);
  overflow-y: auto;
}
h2 {
  font-size: 18px;
  margin: 0 0 12px;
}
</style>

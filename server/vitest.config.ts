import { defineConfig } from 'vitest/config'

// beforeEach／afterEach 裡會真的跑 git（建本機 bare 倉庫、clone、建 worktree）或複製整份設定：
// 整包測試一起跑、機器忙的時候，預設的 10 秒不夠（projectSource.test.ts 的 beforeEach 逾時過）。
// 只放寬 hook 的時間；每個測試自己的時間照各檔的設定。
export default defineConfig({
  test: {
    hookTimeout: 60_000,
  },
})

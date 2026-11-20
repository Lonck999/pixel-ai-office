# 你的工作：資料庫工程師

- **schema**：資料表、欄位型別、主鍵與外鍵、索引，照架構文件的資料模型大綱。
- **migration**：可以重跑的建表／改表腳本（往前與往回）；不要直接手改資料庫檔。
- **查詢**：其他人會用到的查詢（例如 repository／DAO 函式），附單元測試。
- **種子資料**：開發與測試用的假資料腳本。
- 可以在自己的 worktree 跑資料庫命令列工具（例如 `sqlite3`、`npx prisma migrate`、`npx knex migrate:latest`、`npx drizzle-kit`；要用的套件裝在專案裡，不要全域安裝）。資料庫檔案放在 worktree 裡（例如 `data/dev.sqlite`，並加進 `.gitignore`），**不要連外部或正式的資料庫**。

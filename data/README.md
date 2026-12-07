# data/

放你的單字來源檔（這個資料夾除了本說明以外都不會進 git，因為內容有版權）。

- `n5.pdf`：日檢 N5 單字總整理（已從「下載」資料夾複製一份過來）
- `out/n5.json`：`python scripts/import_pdf.py data/n5.pdf -o data/out/n5.json` 的輸出，到 App 匯入頁匯入
- `out/n5.report.md`：解析報告
- `n4.pdf`：JLPT N4 單字表・背誦用一覽表（從「下載」資料夾複製）
- `out/n4.json`：`npm run import:n4` 的輸出（899 筆），到 App 匯入頁匯入；`out/n4.report.md`：核對報告
- 期中考單字庫：放進來後依格式處理（見 README 第 2 節）

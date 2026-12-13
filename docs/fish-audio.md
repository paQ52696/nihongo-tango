# 用 Fish Audio 重新產生單字發音（紀錄與使用說明）

2026-12-13 新增。`scripts/gen-audio.ts` 原本只能用本機的 VOICEVOX（四国めたん）產生音檔，現在多了 **Fish Audio**（雲端 API）可以選。VOICEVOX 的用法完全沒變。

## 這次改了什麼

| 檔案 | 改動 |
|---|---|
| `scripts/gen-audio.ts` | 加 `--engine fish`；第一次執行會問 API 金鑰並存在本機；同時送 3 個請求（最多 5）；遇到 429／5xx／斷線自動等一下重試；金鑰錯誤或額度不足會停下來且不動 `index.json`；每 25 個字存一次進度；新增 `--preview N` 試聽模式 |
| `package.json` | 新增 `npm run gen-audio:fish`（等於 `gen-audio --engine fish`） |
| `.gitignore` | 加 `.fish-audio.local.json`（金鑰）和 `audio-preview/`（試聽檔） |
| `README.md` | 2-5 節加一行連到這份文件 |

## 在 Windows 上怎麼跑

以下指令在 repo 資料夾裡用 PowerShell 或命令提示字元執行。

### 1. 拿到新的腳本

```powershell
git checkout main
git pull origin claude/fish-audio-gen-f4pf48
npm install
```

### 2. 準備單字清單（含 N4）

N5 的 PDF 轉檔 `data/out/n5.json` 只有 N5。**N4、大家的日本語 13–16 的單字／句子／文法、期中考等單字庫只存在 App 裡（也同步在 Supabase），不在 git 也不在 data/**，所以要先從 App 匯出：

1. 在已經登入同步、資料是最新的裝置打開 App
2. 「設定 → 資料備份與還原 → **匯出備份**」，會下載 `nihongo-backup-日期.json`
3. 把這個檔案搬到 repo 的 `data\` 資料夾，改名成 `backup.json`（`data/` 整個在 .gitignore 裡，不會被推上公開 repo）

備份檔包含所有單字庫的所有單字（N5、N4、課文句子、文法…），腳本會自動去掉已刪除的字、重複的字只做一次。內建題庫（動詞、形容詞變化、數字・量詞的每個讀法）不在備份檔裡，用 `--builtin` 加進來。

### 3. 先試聽 5 個字

```powershell
npm run gen-audio:fish -- data/backup.json --preview 5
```

第一次執行會問 **API 金鑰**（到 https://fish.audio/app/api-keys/ 建立），貼上按 Enter 就好。聲音預設是「かわいいこ」，不用輸入。
試聽檔放在 `audio-preview\` 資料夾，不會動到 `public/audio`。

### 4. 正式全部重新產生

```powershell
npm run gen-audio:fish -- data/backup.json --builtin --force
```

- `--force`：因為現有音檔是 VOICEVOX 的，換聲音要全部重做。**只有這第一次要加**。
- 中途斷掉（關掉視窗、網路斷、額度用完）：問題解決後跑同一行，但**拿掉 `--force`**，會從斷掉的地方接著做：
  ```powershell
  npm run gen-audio:fish -- data/backup.json --builtin
  ```
- 之後新增單字：重新匯出備份，再跑上面這行（不加 `--force`），只會補做新的字。

### 5. 推上去讓網站更新

```powershell
git add public/audio
git commit -m "單字發音改用 Fish Audio（かわいいこ）"
git push origin main
```

push 到 main 之後 GitHub Actions 會自動部署。App 設定頁的聲音標示會變成「Fish Audio:かわいいこ」。

## 金鑰和設定放在哪

- **API 金鑰**：存在 repo 根目錄的 `.fish-audio.local.json`，只在你的電腦上，已列在 `.gitignore`。要換金鑰就刪掉這個檔案，下次執行會重新問。
- 也可以不存檔，改用環境變數：`FISH_API_KEY`（金鑰）、`FISH_VOICE_ID`（聲音 ID）、`FISH_MODEL`（模型）。
- 讀取順序（後面的蓋掉前面的）：`.fish-audio.local.json` → 環境變數 → 命令列選項。

| 設定 | 預設值 | 怎麼改 |
|---|---|---|
| 聲音 ID（`reference_id`） | `3dac2f5a837d43458d87918ef24b344d`（公開聲音「かわいいこ」，年輕女性、活潑、動漫感） | `--voice <ID>`、`FISH_VOICE_ID`，或在 `.fish-audio.local.json` 加 `"voiceId"` |
| 模型（`model` header） | `s3-pro-free`（免費開發者方案） | `--model <名稱>`、`FISH_MODEL` |
| 送出的文字 | `kana`：課本的假名讀音 | `--text kanji`：送漢字（語調可能較自然，但可能唸成別的讀法） |
| 同時請求數 | 3 | `--concurrency 1~5` |

> **模型一定要寫 `s3-pro-free`**：Fish Audio 的 `model` header 不寫或寫錯時，會改用付費的 `s3-pro`。腳本預設就是 `s3-pro-free`，換成別的模型時會印出提醒。

聲音 ID 是公開聲音的 ID，不是秘密，所以直接寫在程式裡當預設值；只有 API 金鑰不能進 git。

## 給之後的 Claude Code 看的重點

- **音檔檔名必須用 `audioKey()`**（`src/lib/audioKey.ts`）：`cyrb53(displaySurface(word) + '\t' + speakTextFor(word))`，14 位十六進位。App 播放時用同一個函式算檔名去 `public/audio/<key>.mp3` 找，所以不管用哪個引擎，檔名都不能改算法。同讀音不同漢字（橋／箸）會是不同檔名。
- `public/audio/index.json`：`voice`（聲音名稱，換聲音時要 `--force`）、`credit`（App 設定頁顯示）、`keys`（有音檔的 key 清單；App 只播清單裡有的，沒有的改用瀏覽器語音）。Fish Audio 的 voice／credit 是 `Fish Audio:<聲音名稱>`。
- Fish Audio 請求：`POST https://api.fish.audio/v1/tts`，header `Authorization: Bearer <金鑰>`、`model: s3-pro-free`，JSON body `{ text, reference_id, format: 'pcm', sample_rate: 24000, language: 'ja', normalize: true, latency: 'normal' }`。拿回 16-bit 單聲道 PCM，再用 lamejs 轉成 24 kHz／96 kbps MP3，和 VOICEVOX 產生的規格一樣（每個字約 6 KB）。如果回傳的是 WAV（開頭是 RIFF），會自動找 data 區塊。
- 錯誤處理：429 和 5xx、連線失敗 → 指數退避重試最多 6 次（Fish Audio 不送 Retry-After）；401／403 金鑰錯誤、402 額度不足 → 整批停止。一個字都沒成功時不寫 `index.json`，避免 `--force` 把原本的清單清空。
- 單字來源：N4 等單字庫只在 App（Supabase）裡，用 App 的「匯出備份」JSON（`{ app, version, tables: { words, ... } }`，`loadWords()` 讀 `tables.words`，略過 `deleted` 的字）。不要把備份檔或任何金鑰 commit 進公開 repo。
- 測試：`FISH_API_URL` 環境變數可以把 API 位址換成本機的模擬伺服器（開發測試用）。這次是用模擬伺服器測的（429 重試、金鑰錯誤、試聽、續跑、第一次詢問金鑰），**還沒用真的 Fish Audio 金鑰跑過**；第一次請先用 `--preview` 確認聲音正常。
- 讀音問題：預設送假名，讀音一定對，但少數字的重音可能怪；想改善可以試 `--text kanji`（再用 `--preview` 比較）。單一個字有問題時，可以刪掉 `public/audio/<key>.mp3` 再重跑（不加 `--force`）只補做那個字。

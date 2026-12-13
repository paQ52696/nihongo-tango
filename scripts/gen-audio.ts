// 產生單字發音音檔（MP3），放到 public/audio/，部署後所有裝置都能播
// 有兩種聲音引擎：VOICEVOX（預設，本機執行）和 Fish Audio（雲端 API）。說明見 docs/fish-audio.md
//
// ── VOICEVOX（先打開 VOICEVOX，讓引擎在 http://127.0.0.1:50021 執行）──
//   npm run gen-audio -- data/out/n5.json                 ← import_pdf.py 轉出的 JSON
//   npm run gen-audio -- 備份檔.json                       ← App「設定 → 匯出備份」的檔案（含期中考等所有單字庫）
//   npm run gen-audio -- data/midterm/sentences13-16.csv   ← 匯入頁用的 CSV／Excel（課文句子也可以）
//   npm run gen-audio -- --builtin                        ← 內建題庫（動詞、形容詞變化、數字・量詞的每個讀法）
//   選項：--speaker 四国めたん --style ノーマル --force（重新產生已存在的檔案）
//
// ── Fish Audio（第一次執行會問 API 金鑰，存在 .fish-audio.local.json，不會進 git）──
//   npm run gen-audio:fish -- data/out/n5.json --builtin --force   ← 從 VOICEVOX 換成 Fish Audio 時要加 --force
//   npm run gen-audio:fish -- data/out/n5.json --preview 5         ← 先試聽 5 個字（放在 audio-preview/，不動 public/audio）
//   選項：--voice <聲音 ID> --model s3-pro-free --text kana|kanji --concurrency 3
//
// 已經產生過的字會跳過，所以新增單字後重跑一次即可；中途斷掉也是重跑同一行就會接著做。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Mp3Encoder } from '@breezystack/lamejs'
import { audioKey, speakTextFor } from '../src/lib/audioKey'
import { displaySurface } from '../src/lib/distractors'
import { hasKanji } from '../src/lib/kana'
import { guessKind, guessMapping, parseFile, rowsToDrafts } from '../src/lib/importer'
import { DRILL_SETS } from '../src/data/drills'
import { COUNTERS } from '../src/data/counters'

const VOICEVOX_URL = process.env.VOICEVOX_URL || 'http://127.0.0.1:50021'
const OUT = 'public/audio'
const PREVIEW_OUT = 'audio-preview'
const MANIFEST = join(OUT, 'index.json')
const SAMPLE_RATE = 24000
const KBPS = 96 // 48 kbps 壓縮痕跡明顯；96 kbps 每個字約 6 KB

// Fish Audio 預設值（聲音 ID 是公開聲音，不是秘密，可以放在程式裡；金鑰絕對不能進 git）
const FISH_API = process.env.FISH_API_URL || 'https://api.fish.audio' // 測試用可改成模擬伺服器
const FISH_CONFIG = '.fish-audio.local.json'
const FISH_DEFAULT_VOICE = '3dac2f5a837d43458d87918ef24b344d' // 公開聲音「かわいいこ」（年輕女性、活潑、動漫感）
const FISH_DEFAULT_VOICE_NAME = 'かわいいこ'
// 一定要明確指定免費模型：model header 不寫或寫錯，Fish Audio 會改用付費的 s3-pro
const FISH_DEFAULT_MODEL = 's3-pro-free'
const FISH_MAX_CONCURRENCY = 5 // 免費帳號同時請求數有限制，超過會回 429

type W = { kanji: string; reading: string }
type Opt = {
  engine: 'voicevox' | 'fish'
  files: string[]
  speaker: string
  style: string
  force: boolean
  builtin: boolean
  voice?: string
  model?: string
  text: 'kana' | 'kanji'
  concurrency: number
  preview: number
}

function parseArgs(): Opt {
  const args = process.argv.slice(2)
  const opt: Opt = { engine: 'voicevox', files: [], speaker: '四国めたん', style: 'ノーマル', force: false, builtin: false, text: 'kana', concurrency: 3, preview: 0 }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--engine') {
      const e = args[++i]
      if (e !== 'voicevox' && e !== 'fish') fail(`--engine 只能是 voicevox 或 fish（收到「${e}」）`)
      opt.engine = e
    } else if (a === '--speaker') opt.speaker = args[++i]
    else if (a === '--style') opt.style = args[++i]
    else if (a === '--force') opt.force = true
    else if (a === '--builtin') opt.builtin = true
    else if (a === '--voice') opt.voice = args[++i]
    else if (a === '--model') opt.model = args[++i]
    else if (a === '--text') {
      const t = args[++i]
      if (t !== 'kana' && t !== 'kanji') fail(`--text 只能是 kana 或 kanji（收到「${t}」）`)
      opt.text = t
    } else if (a === '--concurrency') opt.concurrency = Math.max(1, Math.min(FISH_MAX_CONCURRENCY, Number(args[++i]) || 1))
    else if (a === '--preview') opt.preview = Math.max(1, Number(args[++i]) || 5)
    else if (a.startsWith('--')) fail(`不認得的選項：${a}`)
    else opt.files.push(a)
  }
  if (!opt.files.length && !opt.builtin) fail('請指定單字檔，例如：npm run gen-audio -- data/out/n5.json')
  return opt
}

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

/** 讀入 import JSON（{ words: [...] } 或陣列）或 App 的備份檔（{ tables: { words } }） */
function loadWords(file: string): W[] {
  if (!existsSync(file)) fail(`找不到檔案：${file}`)
  // CSV／Excel：和匯入頁同一套解析，算出來的檔名才會和 App 一致
  if (/[.](csv|tsv|txt|xlsx)$/i.test(file)) {
    const buf = readFileSync(file)
    const table = parseFile(file, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length))
    return rowsToDrafts(table, guessMapping(table.headers), guessKind(table))
      .filter((d) => d.reading || d.kanji)
      .map((d) => ({ kanji: d.kanji, reading: d.reading || d.kanji }))
  }
  const j = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))
  const list: any[] = Array.isArray(j) ? j : (j.tables?.words ?? j.words ?? [])
  return list.filter((w) => w && !w.deleted && w.reading).map((w) => ({ kanji: w.kanji ?? '', reading: w.reading }))
}

/** 內建題庫：動詞、形容詞變化的單字，以及數字・量詞題目會唸的每個讀法（例如「3本」さんぼん） */
function builtinWords(): W[] {
  const words: W[] = DRILL_SETS.filter((s) => s.id !== 'counters').flatMap((s) => s.words.map((w) => ({ kanji: w.kanji, reading: w.reading })))
  for (const c of COUNTERS) for (const e of c.entries) words.push({ kanji: e.label, reading: e.reading })
  return words
}

/** 16-bit 單聲道 PCM → MP3（兩個引擎共用，輸出的音檔規格一致） */
function pcmToMp3(pcm: Int16Array, rate: number): Buffer {
  const enc = new Mp3Encoder(1, rate, KBPS)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < pcm.length; i += 1152) chunks.push(enc.encodeBuffer(pcm.subarray(i, i + 1152)))
  chunks.push(enc.flush())
  return Buffer.concat(chunks.map((c) => Buffer.from(c)))
}

function bytesToPcm(bytes: Buffer): Int16Array {
  const even = bytes.length - (bytes.length % 2)
  return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + even))
}

/** 16-bit WAV（找 data 區塊）或沒有檔頭的原始 PCM → MP3 */
function audioToMp3(buf: Buffer, defaultRate: number): Buffer {
  if (buf.toString('ascii', 0, 4) !== 'RIFF') return pcmToMp3(bytesToPcm(buf), defaultRate)
  let pos = 12
  let rate = defaultRate
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4)
    const size = buf.readUInt32LE(pos + 4)
    if (id === 'fmt ') rate = buf.readUInt32LE(pos + 12)
    // 串流輸出的 WAV 有時 data 長度寫 0 或 0xFFFFFFFF，這時就讀到檔尾
    if (id === 'data') return pcmToMp3(bytesToPcm(buf.subarray(pos + 8, size && size !== 0xffffffff ? pos + 8 + size : buf.length)), rate)
    pos += 8 + size + (size % 2)
  }
  throw new Error('WAV 格式無法解析')
}

// ───────────────────────── 引擎介面 ─────────────────────────

type Engine = {
  /** 寫進 index.json 的聲音名稱（換聲音時要 --force） */
  voice: string
  /** App 設定頁顯示的聲音標示 */
  credit: string
  /** 同時處理幾個字 */
  concurrency: number
  synth(w: W): Promise<{ mp3: Buffer; note?: 'kanaFallback' }>
}

// ───────────────────────── VOICEVOX ─────────────────────────

async function vvApi(path: string, init?: RequestInit) {
  const res = await fetch(VOICEVOX_URL + path, init)
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status} ${await res.text()}`)
  return res
}

async function voicevoxEngine(opt: Opt): Promise<Engine> {
  try {
    await vvApi('/version')
  } catch {
    fail(`連不到 VOICEVOX 引擎（${VOICEVOX_URL}）。請先打開 VOICEVOX 再執行。`)
  }
  const speakers: { name: string; styles: { name: string; id: number }[] }[] = await (await vvApi('/speakers')).json()
  const sp = speakers.find((s) => s.name === opt.speaker)
  if (!sp) fail(`找不到聲音「${opt.speaker}」。可用：${speakers.map((s) => s.name).join('、')}`)
  const st = sp.styles.find((s) => s.name === opt.style)
  if (!st) fail(`「${opt.speaker}」沒有「${opt.style}」風格。可用：${sp.styles.map((s) => s.name).join('、')}`)
  const speaker = st.id

  const audioQuery = async (text: string) => (await vvApi(`/audio_query?text=${encodeURIComponent(text)}&speaker=${speaker}`, { method: 'POST' })).json()
  const moras = (q: any): string =>
    q.accent_phrases.flatMap((p: any) => [...p.moras, ...(p.pause_mora ? [p.pause_mora] : [])].map((m: any) => m.text)).join('')

  /** 先用漢字查詢（重音比較準）；VOICEVOX 唸出來的音跟課本讀音不同時（例如熟字訓），改用假名 */
  async function buildQuery(w: W) {
    const kanaQ = await audioQuery(speakTextFor(w))
    const surface = displaySurface(w)
    let q = kanaQ
    let usedKanji = false
    if (hasKanji(surface)) {
      const kanjiQ = await audioQuery(surface)
      if (moras(kanjiQ) === moras(kanaQ)) {
        q = kanjiQ
        usedKanji = true
      }
    }
    q.outputSamplingRate = SAMPLE_RATE
    q.outputStereo = false
    q.prePhonemeLength = 0.05
    q.postPhonemeLength = 0.1
    return { q, usedKanji }
  }

  return {
    voice: `${opt.speaker}（${opt.style}）`,
    credit: `VOICEVOX:${opt.speaker}`,
    concurrency: 1, // 本機引擎一次一個就好
    async synth(w) {
      const { q, usedKanji } = await buildQuery(w)
      const wav = Buffer.from(
        await (await vvApi(`/synthesis?speaker=${speaker}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(q) })).arrayBuffer(),
      )
      return { mp3: audioToMp3(wav, SAMPLE_RATE), note: !usedKanji && hasKanji(displaySurface(w)) ? 'kanaFallback' : undefined }
    },
  }
}

// ───────────────────────── Fish Audio ─────────────────────────

type FishConfig = { apiKey?: string; voiceId?: string; voiceName?: string; model?: string }

/** 金鑰與設定的來源（後面的蓋掉前面的）：.fish-audio.local.json → 環境變數 → 命令列選項 */
async function loadFishConfig(opt: Opt): Promise<Required<FishConfig>> {
  let saved: FishConfig = {}
  if (existsSync(FISH_CONFIG)) {
    try {
      saved = JSON.parse(readFileSync(FISH_CONFIG, 'utf8'))
    } catch {
      fail(`${FISH_CONFIG} 格式壞掉了，刪掉它再執行一次就會重新問金鑰。`)
    }
  }
  let apiKey = process.env.FISH_API_KEY || saved.apiKey || ''
  if (!apiKey) {
    if (!process.stdin.isTTY) fail(`沒有 Fish Audio API 金鑰。請設定環境變數 FISH_API_KEY，或在終端機直接執行讓它問你。`)
    console.log('第一次使用 Fish Audio，需要 API 金鑰（到 https://fish.audio/app/api-keys/ 建立）。')
    console.log(`金鑰只會存在這台電腦的 ${FISH_CONFIG}（已列在 .gitignore，不會被 commit）。`)
    console.log(`聲音預設用「${FISH_DEFAULT_VOICE_NAME}」（${FISH_DEFAULT_VOICE}）；要換聲音見 docs/fish-audio.md。`)
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    apiKey = (await rl.question('貼上 API 金鑰後按 Enter：')).trim()
    rl.close()
    if (!apiKey) fail('沒有輸入金鑰，已取消。')
    saved = { ...saved, apiKey }
    writeFileSync(FISH_CONFIG, JSON.stringify(saved, null, 2) + '\n')
    console.log(`已存到 ${FISH_CONFIG}。之後執行不會再問；要換金鑰就刪掉這個檔案。\n`)
  }
  const voiceId = opt.voice || process.env.FISH_VOICE_ID || saved.voiceId || FISH_DEFAULT_VOICE
  const model = opt.model || process.env.FISH_MODEL || saved.model || FISH_DEFAULT_MODEL
  const voiceName = voiceId === FISH_DEFAULT_VOICE ? FISH_DEFAULT_VOICE_NAME : (saved.voiceId === voiceId && saved.voiceName) || ''
  return { apiKey, voiceId, voiceName, model }
}

class FatalError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fishEngine(opt: Opt): Promise<Engine> {
  const cfg = await loadFishConfig(opt)
  const auth = { Authorization: `Bearer ${cfg.apiKey}` }

  // 查聲音名稱（只用來顯示和寫進 index.json；查不到就用 ID）
  let name = cfg.voiceName
  if (!name) {
    try {
      const res = await fetch(`${FISH_API}/model/${encodeURIComponent(cfg.voiceId)}`, { headers: auth })
      if (res.ok) name = ((await res.json()) as { title?: string }).title ?? ''
    } catch {
      /* 查不到沒關係 */
    }
  }
  name ||= cfg.voiceId
  console.log(`Fish Audio：聲音「${name}」（${cfg.voiceId}），模型 ${cfg.model}，送出${opt.text === 'kana' ? '假名' : '漢字'}，同時 ${opt.concurrency} 個`)
  if (cfg.model !== FISH_DEFAULT_MODEL) console.log(`  注意：模型不是 ${FISH_DEFAULT_MODEL}，可能會用到付費額度。`)

  async function tts(text: string): Promise<Buffer> {
    const body = JSON.stringify({
      text,
      reference_id: cfg.voiceId,
      format: 'pcm', // 拿原始 16-bit PCM，自己轉成和 VOICEVOX 一樣規格的 MP3（24 kHz、96 kbps）
      sample_rate: SAMPLE_RATE,
      language: 'ja',
      normalize: true,
      latency: 'normal',
    })
    let lastErr = ''
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) await sleep(Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 500)
      let res: Response
      try {
        res = await fetch(`${FISH_API}/v1/tts`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', model: cfg.model }, body })
      } catch (e) {
        lastErr = `連線失敗：${(e as Error).message}`
        continue // 網路問題：等一下重試
      }
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length < 2000) throw new Error(`回傳的音訊太短（${buf.length} bytes）`)
        return buf
      }
      const msg = (await res.text().catch(() => '')).slice(0, 300)
      if (res.status === 401 || res.status === 403) throw new FatalError(`金鑰被拒絕（HTTP ${res.status}）。請確認 ${FISH_CONFIG} 裡的金鑰，或刪掉這個檔案重新輸入。${msg}`)
      if (res.status === 402) throw new FatalError(`Fish Audio 額度不足（HTTP 402）。${msg}`)
      if (res.status === 429 || res.status >= 500) {
        lastErr = `HTTP ${res.status} ${msg}`
        continue // 太多請求或伺服器忙：等一下重試
      }
      throw new Error(`HTTP ${res.status} ${msg}`)
    }
    throw new Error(`重試 6 次仍失敗：${lastErr}`)
  }

  return {
    voice: `Fish Audio:${name}`,
    credit: `Fish Audio:${name}`,
    concurrency: opt.concurrency,
    async synth(w) {
      // 預設送課本的假名讀音：保證讀音正確（漢字可能被唸成別的讀法）；--text kanji 改送漢字，語調可能比較自然
      const text = opt.text === 'kanji' ? displaySurface(w) : speakTextFor(w)
      return { mp3: audioToMp3(await tts(text), SAMPLE_RATE) }
    },
  }
}

// ───────────────────────── 主程式 ─────────────────────────

async function main() {
  const opt = parseArgs()

  // 同一個字在多個檔案或單字庫裡出現只做一次（檔名一律用 audioKey，App 才找得到）
  const todo = new Map<string, W>()
  for (const f of opt.files) for (const w of loadWords(f)) todo.set(audioKey(w), w)
  if (opt.builtin) for (const w of builtinWords()) todo.set(audioKey(w), w)

  const engine = opt.engine === 'fish' ? await fishEngine(opt) : await voicevoxEngine(opt)

  // 試聽模式：只做前 N 個字到 audio-preview/，不動 public/audio 和 index.json
  if (opt.preview) {
    mkdirSync(PREVIEW_OUT, { recursive: true })
    const picks = [...todo.values()].slice(0, opt.preview)
    for (const w of picks) {
      const name = `${displaySurface(w)}_${speakTextFor(w)}`.replace(/[\\/:*?"<>|\s]/g, '_')
      try {
        writeFileSync(join(PREVIEW_OUT, name + '.mp3'), (await engine.synth(w)).mp3)
        console.log(`  ✓ ${PREVIEW_OUT}/${name}.mp3`)
      } catch (e) {
        console.log(`  ✗ ${name}：${(e as Error).message}`)
        if (e instanceof FatalError) break
      }
    }
    console.log(`試聽檔在 ${PREVIEW_OUT}/ 資料夾，聽起來沒問題再拿掉 --preview 正式產生。`)
    return
  }

  mkdirSync(OUT, { recursive: true })
  const manifest: { voice: string; credit: string; keys: string[] } = existsSync(MANIFEST)
    ? JSON.parse(readFileSync(MANIFEST, 'utf8'))
    : { voice: engine.voice, credit: engine.credit, keys: [] }
  if (manifest.voice !== engine.voice && !opt.force) {
    fail(`現有音檔是「${manifest.voice}」，要換成「${engine.voice}」請加 --force 全部重新產生。`)
  }
  manifest.voice = engine.voice
  manifest.credit = engine.credit
  const keys = new Set(opt.force ? [] : manifest.keys)
  const saveManifest = () => {
    manifest.keys = [...keys].sort()
    writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + '\n')
  }

  const queue = [...todo].filter(([key]) => {
    const ok = !opt.force && keys.has(key) && existsSync(join(OUT, key + '.mp3'))
    return !ok
  })
  const skipped = todo.size - queue.length
  console.log(`共 ${todo.size} 個字，要產生 ${queue.length} 個（已存在略過 ${skipped} 個）`)

  let made = 0
  let kanaFallback = 0
  let fatal = ''
  const failed: string[] = []
  let next = 0
  async function worker() {
    while (!fatal && next < queue.length) {
      const [key, w] = queue[next++]
      try {
        const { mp3, note } = await engine.synth(w)
        writeFileSync(join(OUT, key + '.mp3'), mp3)
        keys.add(key)
        if (note === 'kanaFallback') kanaFallback++
        made++
        if (made % 25 === 0) {
          console.log(`  …已產生 ${made} / ${queue.length}`)
          saveManifest() // 中途斷掉也不會白做
        }
      } catch (e) {
        if (e instanceof FatalError) fatal = e.message
        else failed.push(`${displaySurface(w)}（${speakTextFor(w)}）：${(e as Error).message}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(engine.concurrency, Math.max(1, queue.length)) }, worker))

  // 一個都沒做成（例如金鑰錯誤）就不動 index.json，免得 --force 把原本的音檔清單清空
  if (made > 0) saveManifest()
  console.log(`完成：新產生 ${made} 個、已存在略過 ${skipped} 個、失敗 ${failed.length} 個（聲音：${engine.voice}）`)
  if (kanaFallback) console.log(`其中 ${kanaFallback} 個字 VOICEVOX 的漢字讀法跟課本不同，改用假名發音`)
  for (const f of failed) console.log('  ✗ ' + f)
  if (fatal) {
    console.log(`\n中途停止：${fatal}`)
    if (made > 0) console.log('已做好的音檔都保留了；問題解決後重跑同一行指令，但「拿掉 --force」，就會接著做。')
    else console.log('還沒產生任何音檔，原本的音檔和 index.json 都沒動；問題解決後重跑同一行指令即可。')
    process.exitCode = 1
  } else if (failed.length) console.log('有失敗的字：重跑同一行指令，但「拿掉 --force」，會只補做失敗的。')
  console.log('記得 commit 並 push public/audio/，網站才會有新的音檔。')
}

main()

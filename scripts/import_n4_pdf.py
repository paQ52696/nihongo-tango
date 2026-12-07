#!/usr/bin/env python3
"""
JLPT N4 單字表（背誦用一覽表）PDF → JSON（給 App 的「匯入」頁使用）

版面觀察（data/n4.pdf，10 頁、903 個單字，依五十音排列）：
  - 每頁左右兩欄，沒有表格線；每個字一列：假名 | 漢字 | 詞性 | 中文意思
  - 欄位靠字型分辨：KleeOne-SemiBold＝假名、KleeOne-Regular＝漢字、
    PingFang Semibold 6pt＝詞性（每個字剛好一個，當作錨點）、PingFang Regular 7.9pt＝中文
  - 長的假名／漢字會折到下一行（「いちにちじゅ／う」「お待たせし／ました」）
  - 「あ行 159 個」這種小標題字型不同，直接略過；這一行的名稱記到「課次」，可以依行練習
  - 部分漢字是康熙部首字元（⽇ U+2F47 → 日 U+65E5），一律換成一般漢字
  - 沒有例句欄 → 例句、例句翻譯留空

用法：
  python scripts/import_n4_pdf.py data/n4.pdf -o data/out/n4.json
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter
from datetime import datetime
from pathlib import Path

try:
    import pdfplumber
except ImportError:  # pragma: no cover
    sys.exit('請先安裝 pdfplumber：pip install pdfplumber')

KANA_RE = re.compile(r'^[぀-ヿー]+$')
SECTION_RE = re.compile(r'^([あ-ん])⾏$|^([あ-ん])行$')

# CJK 部首補充區（U+2E80–2EFF）的字 NFKC 不會轉，手動對應
RADICAL_SUPPLEMENT = {
    '⻘': '青', '⻑': '長', '⻄': '西', '⻝': '食', '⻩': '黄', '⻤': '鬼', '⻭': '歯',
    '⻲': '亀', '⻨': '麦', '⺠': '民', '⻁': '虎', '⻆': '角', '⻖': '阝',
    '⻍': '辶', '⺟': '母', '⺤': '爫', '⻏': '阝', '⻊': '足', '⻋': '车', '⻈': '讠',
}


def norm(s: str) -> str:
    """只把康熙部首／部首補充區的字換成一般漢字（全形括號等其他字元保留原樣）"""
    out = []
    for ch in s:
        cp = ord(ch)
        if 0x2F00 <= cp <= 0x2FDF:
            out.append(unicodedata.normalize('NFKC', ch))
        elif 0x2E80 <= cp <= 0x2EFF:
            if ch not in RADICAL_SUPPLEMENT:
                raise ValueError(f'未知的部首字元 U+{cp:04X} {ch}，請加到 RADICAL_SUPPLEMENT')
            out.append(RADICAL_SUPPLEMENT[ch])
        else:
            out.append(ch)
    return ''.join(out)


def role(w) -> str | None:
    font = w['fontname'].split('+')[-1]
    size = round(w['size'], 1)
    if font == 'KleeOne-SemiBold' and abs(size - 9.4) < 0.3:
        return 'reading'
    if font == 'KleeOne-Regular' and abs(size - 9.4) < 0.3:
        return 'kanji'
    if font == 'PingFangTC-Semibold' and abs(size - 6.0) < 0.3:
        return 'pos'
    if font == 'PingFangTC-Regular' and abs(size - 7.9) < 0.3:
        return 'meaning'
    if font == 'PingFangTC-Semibold' and abs(size - 9.0) < 0.3:
        return 'section'
    return None


def join(ws) -> str:
    return ''.join(w['text'] for w in sorted(ws, key=lambda w: (round(w['top']), w['x0'])))


def parse_pdf(path: Path):
    words, failures = [], []
    sections: Counter = Counter()
    with pdfplumber.open(str(path)) as pdf:
        for pno, page in enumerate(pdf.pages, start=1):
            mid = page.width / 2
            ws = [dict(w, role=role(w)) for w in page.extract_words(x_tolerance=1.5, extra_attrs=['fontname', 'size'])]
            for col in (0, 1):
                cw = [w for w in ws if w['role'] and ((w['x0'] < mid) == (col == 0))]
                anchors = sorted((w for w in cw if w['role'] == 'pos'), key=lambda w: w['top'])
                heads = sorted((w for w in cw if w['role'] == 'section'), key=lambda w: w['top'])
                for i, a in enumerate(anchors):
                    lo = a['top'] - 4
                    hi = anchors[i + 1]['top'] - 4 if i + 1 < len(anchors) else page.height
                    band = [w for w in cw if lo <= w['top'] < hi and w['role'] in ('reading', 'kanji', 'meaning')]
                    # 小標題（例如「か行」）以下才算該行；同一欄沒有小標題就沿用前一個
                    above = [h for h in heads if h['top'] < a['top']]
                    if above:
                        m = SECTION_RE.match(norm(above[-1]['text']))
                        cur_section = (m.group(1) or m.group(2)) + '行' if m else norm(above[-1]['text'])
                    else:
                        cur_section = words[-1]['lesson'] if words else ''
                    reading = norm(join([w for w in band if w['role'] == 'reading']))
                    kanji = norm(join([w for w in band if w['role'] == 'kanji']))
                    meaning = norm(join([w for w in band if w['role'] == 'meaning']))
                    pos = norm(a['text'])
                    raw = f'{reading} | {kanji} | {pos} | {meaning}'
                    if not reading or not KANA_RE.match(reading):
                        failures.append({'page': pno, 'line': raw, 'reason': '讀音不是假名'})
                        continue
                    if not meaning:
                        failures.append({'page': pno, 'line': raw, 'reason': '缺中文意思'})
                        continue
                    sections[cur_section] += 1
                    words.append(
                        {
                            'no': len(words) + 1,
                            'kanji': kanji,
                            'reading': reading,
                            'pos': pos,
                            'posGuessed': False,
                            'meaning': meaning,
                            'example': '',
                            'exampleTranslation': '',
                            'page': pno,
                            'lesson': cur_section,
                            'tags': ['N4'],
                            'note': '',
                        }
                    )
    return words, failures, sections


def hira(s: str) -> str:
    return ''.join(chr(ord(c) - 0x60) if 'ァ' <= c <= 'ヶ' else c for c in s)


def merge_duplicates(words):
    """漢字＋讀音相同的字合併成一筆（App 匯入時檔案內重複的第二筆會被略過）。
    詞性不同（結構：な形容詞／副詞）→ 第二個意思接在後面並註明詞性；詞性相同 → 只留第一筆。"""
    out, merged, seen = [], [], {}
    for w in words:
        # 跟 App 的 wordKey 一樣：沒有漢字時片假名＝平假名（コーヒー＝こーひー）
        key = (w['kanji'] or hira(w['reading']), hira(w['reading']))
        first = seen.get(key)
        if first is None:
            seen[key] = w
            out.append(w)
            continue
        if not w['kanji'] and w['reading'] != first['reading']:
            merged.append(
                f'{w["reading"]}（{w["meaning"]}）：App 把只有假名的字的片假名／平假名視為同一字，'
                f'會跟 {first["reading"]}（{first["meaning"]}）撞在一起，所以略過；需要的話請在 App 裡手動新增'
            )
        elif w['pos'] != first['pos']:
            first['meaning'] += f'；（{w["pos"]}）{w["meaning"]}'
            first['note'] = '；'.join(x for x in (first['note'], f'也當{w["pos"]}用') if x)
            merged.append(f'{w["kanji"] or w["reading"]}／{w["reading"]}：{first["pos"]}＋{w["pos"]} 合併成一筆')
        else:
            merged.append(f'{w["kanji"] or w["reading"]}／{w["reading"]}：重複列出，保留「{first["meaning"]}」，略過「{w["meaning"]}」')
    for i, w in enumerate(out, start=1):
        w['no'] = i
    return out, merged


def section_counts(path: Path) -> dict[str, int]:
    """PDF 小標題寫的每行字數（「あ行 159 個」），用來核對"""
    out = {}
    with pdfplumber.open(str(path)) as pdf:
        for page in pdf.pages:
            ws = page.extract_words(x_tolerance=1.5, extra_attrs=['fontname', 'size'])
            for i, w in enumerate(ws):
                if role(w) == 'section' and i + 1 < len(ws) and ws[i + 1]['text'].isdigit():
                    m = SECTION_RE.match(norm(w['text']))
                    if m:
                        out[(m.group(1) or m.group(2)) + '行'] = int(ws[i + 1]['text'])
    return out


def write_report(path: Path, src: Path, words, failures, sections, expected, merged):
    lines = [
        f'# 匯入報告：{src.name}',
        f'產生時間：{datetime.now():%Y-%m-%d %H:%M}',
        '',
        f'- 成功解析：{sum(sections.values())} 筆（PDF 標示共 {sum(expected.values())} 個），合併重複後 {len(words)} 筆',
        f'- 解析失敗：{len(failures)} 筆',
        f'- 沒有漢字表記（外來語或習慣寫假名）：{sum(1 for w in words if not w["kanji"])} 筆（不會出「漢字→讀音」題）',
        '- 詞性：直接取自 PDF（不是推測）',
        '- 例句、例句翻譯：PDF 沒有這兩欄，留空',
        '- 課次：記成五十音的「行」（あ行、か行……），練習時可以依行選範圍',
        '',
        '## 各行字數核對',
        '',
    ]
    for k in expected:
        mark = '✓' if sections.get(k) == expected[k] else '✗'
        lines.append(f'- {mark} {k}：解析 {sections.get(k, 0)}／PDF 標示 {expected[k]}')
    lines += ['', '## 解析失敗（需要手動修正）', '']
    lines += [f'- p.{f["page"]}：{f["reason"]}　{f["line"]}' for f in failures] or ['（沒有）']
    lines += ['', '## 檔案內重複（漢字＋讀音相同，已合併）', '']
    lines += [f'- {m}' for m in merged] or ['（沒有）']
    lines += ['', '## 詞性統計', '']
    lines += [f'- {p}：{n}' for p, n in Counter(w['pos'] for w in words).most_common()]
    path.write_text('\n'.join(lines) + '\n', encoding='utf-8')


def main(argv=None):
    ap = argparse.ArgumentParser(description='JLPT N4 單字表 PDF → JSON')
    ap.add_argument('pdf', type=Path)
    ap.add_argument('-o', '--output', type=Path, default=None, help='輸出 JSON（預設：與 PDF 同名 .json）')
    ap.add_argument('--report', type=Path, default=None, help='報告檔（預設：輸出檔名 .report.md）')
    a = ap.parse_args(argv)
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    import logging

    logging.disable(logging.CRITICAL)  # 這份 PDF 的字型缺 FontBBox，pdfminer 會洗版警告
    out = a.output or a.pdf.with_suffix('.json')
    report = a.report or out.with_suffix('.report.md')
    words, failures, sections = parse_pdf(a.pdf)
    words, merged = merge_duplicates(words)
    expected = section_counts(a.pdf)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps({'source': a.pdf.name, 'generatedAt': datetime.now().isoformat(timespec='seconds'), 'words': words}, ensure_ascii=False, indent=1),
        encoding='utf-8',
    )
    write_report(report, a.pdf, words, failures, sections, expected, merged)
    bad = [k for k in expected if sections.get(k) != expected[k]]
    print(f'成功 {sum(sections.values())} 筆（合併重複後 {len(words)} 筆）、失敗 {len(failures)} 筆；各行字數不符：{bad or "無"}')
    print(f'輸出：{out}')
    print(f'報告：{report}')
    return 0 if words and not failures and not bad else 1


if __name__ == '__main__':
    sys.exit(main())

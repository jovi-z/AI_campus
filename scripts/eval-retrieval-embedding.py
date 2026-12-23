#!/usr/bin/env python3
"""
Offline Memory Retrieval Ablation Benchmark for AI_campus (Jinghu Campus).

Compares 4 Top-6 memory retrieval strategies on a real campus memory corpus
extracted from formal 3-day DeepSeek simulation logs:
  1. baseline         : Fixed priority + reverse chronological order (original)
  2. hybrid-bm25      : 0.45 * BM25(CJK 1/2-gram) + 0.25 * recency + 0.30 * importance
  3. hybrid-embedding : 0.45 * BGE-small-zh cosine + 0.25 * recency + 0.30 * importance
  4. hybrid-dual      : 0.45 * (0.5 * BM25 + 0.5 * BGE) + 0.25 * recency + 0.30 * importance

Uses local ONNX Runtime + numpy with BAAI/bge-small-zh-v1.5 (Xenova ONNX export),
requiring no PyTorch installation and zero external API cost.
"""

from __future__ import annotations

import csv
import json
import math
import os
import re
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = ROOT / ".local" / "models" / "bge-small-zh-v1.5"
OUT_DIR = ROOT / "docs" / "eval-results" / "retrieval-ablation"

VOCAB_URL = "https://hf-mirror.com/BAAI/bge-small-zh-v1.5/resolve/main/vocab.txt"
ONNX_URL = "https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model.onnx"

TICKS_PER_DAY = 144
HALF_LIFE_HOURS = 24.0
W_REL = 0.45
W_REC = 0.25
W_IMP = 0.30
BM25_K1 = 1.5
BM25_B = 0.75
TOP_K = 6
BGE_QUERY_PREFIX = "为这个句子生成表示以用于检索相关文章："


@dataclass(frozen=True)
class MemoryItem:
    id: str
    priority: int
    day: int
    tick: int
    importance: float
    text: str


@dataclass(frozen=True)
class QueryCase:
    id: str
    category: str  # "A_exact" | "B_paraphrase" | "C_crossday"
    query: str
    eval_day: int
    eval_tick: int
    relevant_ids: Tuple[str, ...]
    note: str


# ---------------------------------------------------------------------------
# 1. Real campus memory corpus (40 items directly from formal-v1-llm-hybrid-d3)
# ---------------------------------------------------------------------------
CORPUS: List[MemoryItem] = [
    # Day 1 memories
    MemoryItem("m01", 1, 1, 50, 0.90, "亲历 · 早餐有青菜汤面"),
    MemoryItem("m02", 1, 1, 52, 0.90, "亲历 · 早餐有鲜肉包和豆浆"),
    MemoryItem("m03", 1, 1, 58, 0.92, "亲历 · 建筑设计基础 · 图书馆窗洞的采光剖面"),
    MemoryItem("m04", 1, 1, 60, 0.92, "亲历 · 数据结构 · 用队列找到最短换乘路线"),
    MemoryItem("m05", 1, 1, 62, 0.92, "亲历 · 植物形态学 · 辨认镜湖岸边的单叶与复叶"),
    MemoryItem("m06", 1, 1, 64, 0.92, "亲历 · 城市调查方法 · 广场人流的十分钟抽样"),
    MemoryItem("m07", 1, 1, 66, 0.92, "亲历 · 环境监测 · 校准水样的溶解氧读数"),
    MemoryItem("m08", 1, 1, 68, 0.92, "亲历 · 校园田野笔记 · 把观察和推测分开写"),
    MemoryItem("m09", 1, 1, 70, 0.92, "亲历 · 中国现代文学 · 现代诗里的日常口语"),
    MemoryItem("m10", 1, 1, 72, 0.88, "亲自读到公告 · 食堂上新 · 午餐二号窗口轮换供应椒盐南瓜，小份也可以单点，以当天菜单为准。"),
    MemoryItem("m11", 1, 1, 74, 0.85, "亲历 · 午餐有菌菇米线"),
    MemoryItem("m12", 1, 1, 76, 0.85, "亲历 · 午餐有番茄鸡蛋盖饭"),
    MemoryItem("m13", 1, 1, 82, 0.92, "亲自看到告示 · 光影里的校园摄影展 · 周二至周五每天 9:00–20:00，图书馆，在大厅展出，可自由参观。"),
    MemoryItem("m14", 1, 1, 84, 0.90, "亲自看到告示 · 周末读书会招募 · 周六 15:00–16:00，图书馆，窗边碰头，每人带一本最近读过的书。"),
    MemoryItem("m15", 1, 1, 86, 0.90, "亲自看到告示 · 跑团招新 · 周三 18:00–18:30，操场，南门集合，三公里慢跑，新手也欢迎。"),
    MemoryItem("m16", 1, 1, 90, 0.90, "亲历 · 在图书馆读过《春芽与叶片：校园植物辨识图鉴》"),
    MemoryItem("m17", 1, 1, 94, 0.90, "亲历 · 在图书馆读过《现代诗选与赏读》"),
    MemoryItem("m18", 2, 1, 98, 0.65, "执行记录 · 在图书馆自习。 原打算（结果仅以上述记录为准）· 建筑草图"),
    MemoryItem("m19", 2, 1, 102, 0.65, "执行记录 · 在图书馆自习。 原打算（结果仅以上述记录为准）· 数据结构：最短换乘路线的边界条件"),
    MemoryItem("m20", 1, 1, 110, 0.85, "亲历 · 晚餐有小馄饨"),
    MemoryItem("m21", 1, 1, 112, 0.85, "亲历 · 晚餐有冬瓜排骨汤"),
    # Day 2 memories
    MemoryItem("m22", 1, 2, 52, 0.88, "亲历 · 早餐有小米粥"),
    MemoryItem("m23", 1, 2, 58, 0.92, "亲历 · 建筑制图 · 用剖面标出楼梯的净高"),
    MemoryItem("m24", 1, 2, 60, 0.92, "亲历 · 高等数学 · 用积分估算不规则面积"),
    MemoryItem("m25", 1, 2, 62, 0.92, "亲历 · 学术写作 · 记录材料来源与引文"),
    MemoryItem("m26", 1, 2, 64, 0.92, "亲历 · 离散数学 · 用图描述教室之间的连通性"),
    MemoryItem("m27", 1, 2, 66, 0.92, "亲历 · 细胞生物学 · 显微镜下的叶绿体"),
    MemoryItem("m28", 1, 2, 68, 0.92, "亲历 · 水污染控制 · 湖水富营养化的常见指标"),
    MemoryItem("m29", 1, 2, 72, 0.88, "亲历 · 午餐有土豆牛腩饭"),
    MemoryItem("m30", 1, 2, 74, 0.88, "亲历 · 午餐有酸汤鱼粉"),
    MemoryItem("m31", 1, 2, 80, 0.93, "实际参加 · 逛了《光影里的校园摄影展》，在一张镜湖倒影的照片前停了下来。"),
    MemoryItem("m32", 1, 2, 84, 0.92, "亲自看到告示 · 公共讲座：一扇窗的四季 · 周四 19:00–20:00，教学楼，一层，方砚老师带大家从窗户看校园建筑，免预约。"),
    MemoryItem("m33", 1, 2, 88, 0.90, "亲历 · 在图书馆读过《建筑采光与空间速写》"),
    MemoryItem("m34", 1, 2, 92, 0.90, "亲历 · 在图书馆读过《湖泊生态与水质采样实务》"),
    MemoryItem("m35", 1, 2, 96, 0.90, "亲历 · 在图书馆读过《城市街区与公共空间调查》"),
    MemoryItem("m36", 1, 2, 108, 0.86, "亲历 · 晚餐有荠菜水饺"),
    # Day 3 memories (recent distractors & activities)
    MemoryItem("m37", 1, 3, 52, 0.86, "亲历 · 早餐有鸡蛋饼"),
    MemoryItem("m38", 1, 3, 74, 0.86, "亲历 · 午餐有香菇青菜"),
    MemoryItem("m39", 1, 3, 106, 0.92, "实际参加 · 在操场参加了30分钟跑团活动，跟着队伍慢跑。"),
    MemoryItem("m40", 1, 3, 112, 0.86, "亲历 · 晚餐有玉米浓汤"),
    MemoryItem("m41", 2, 3, 114, 0.58, "交谈自述（未经核实） · 刚下课？在看门口那张窗子海报，字太小没看清。"),
    MemoryItem("m42", 3, 3, 116, 0.42, "听说，未核实 · 土豆牛腩饭"),
    MemoryItem("m43", 3, 3, 117, 0.42, "听说，未核实 · 小馄饨"),
    MemoryItem("m44", 1, 3, 118, 0.88, "亲历 · 早餐有葱油花卷"),
]

# ---------------------------------------------------------------------------
# 2. 30 Ground-Truth Queries across 3 Stratified Categories (10 each)
# ---------------------------------------------------------------------------
QUERIES: List[QueryCase] = [
    # Category A: Exact entity & locale queries (BM25 strong zone)
    QueryCase("A01", "A_exact", "图书馆 光影里的校园摄影展 参观", 3, 120, ("m13", "m31"), "精确实体：摄影展"),
    QueryCase("A02", "A_exact", "数据结构 最短换乘路线 边界条件", 3, 120, ("m04", "m19"), "精确实体：数据结构"),
    QueryCase("A03", "A_exact", "公共讲座 一扇窗的四季 教学楼 方砚", 3, 120, ("m32",), "精确实体：校园建筑讲座"),
    QueryCase("A04", "A_exact", "环境监测 水样 溶解氧 湖泊生态与水质采样实务", 3, 120, ("m07", "m34"), "精确实体：水样监测与采样书"),
    QueryCase("A05", "A_exact", "周末读书会 招募 图书馆", 3, 120, ("m14",), "精确实体：读书会"),
    QueryCase("A06", "A_exact", "跑团招新 操场 三公里慢跑", 3, 120, ("m15", "m39"), "精确实体：操场跑团"),
    QueryCase("A07", "A_exact", "中国现代文学 现代诗选与赏读", 3, 120, ("m09", "m17"), "精确实体：现代诗"),
    QueryCase("A08", "A_exact", "建筑制图 楼梯 净高 剖面", 3, 120, ("m23",), "精确实体：建筑制图"),
    QueryCase("A09", "A_exact", "食堂 二号窗口 椒盐南瓜", 3, 120, ("m10",), "精确实体：食堂公告"),
    QueryCase("A10", "A_exact", "镜湖 植物形态学 单叶与复叶 辨识图鉴", 3, 120, ("m05", "m16"), "精确实体：植物形态"),

    # Category B: Paraphrase / implicit semantic queries (low lexical overlap -> Embedding zone)
    QueryCase("B01", "B_paraphrase", "想找个室外有氧运动组织一起锻炼身体", 3, 120, ("m15", "m39"), "同义改写：室外有氧锻炼 <-> 操场跑团慢跑"),
    QueryCase("B02", "B_paraphrase", "中午想吃热乎的汤粉或者带汤的面条", 3, 120, ("m11", "m30"), "同义改写：汤粉/面条 <-> 菌菇米线/酸汤鱼粉"),
    QueryCase("B03", "B_paraphrase", "手绘画图和室内光线设计的参考资料", 3, 120, ("m03", "m18", "m33"), "同义改写：手绘画图光线 <-> 建筑草图/采光速写"),
    QueryCase("B04", "B_paraphrase", "怎么靠数学工具求曲线围成的不规则图形大小", 3, 120, ("m24",), "同义改写：求不规则图形大小 <-> 积分估算不规则面积"),
    QueryCase("B05", "B_paraphrase", "写论文时如何规范标注参考出处和文献格式", 3, 120, ("m25",), "同义改写：参考文献格式 <-> 学术写作记录材料来源与引文"),
    QueryCase("B06", "B_paraphrase", "晚饭想来份带馅儿的主食或者清淡热汤", 3, 120, ("m20", "m21", "m36", "m40"), "同义改写：带馅主食/热汤 <-> 荠菜水饺/小馄饨/排骨汤"),
    QueryCase("B07", "B_paraphrase", "用网络节点模型分析各个房间怎么互相连通", 3, 120, ("m26",), "同义改写：网络节点连通 <-> 离散数学用图描述教室连通性"),
    QueryCase("B08", "B_paraphrase", "在实验仪器下观察绿色植物细胞的内部结构", 3, 120, ("m27",), "同义改写：实验仪器看细胞结构 <-> 显微镜下的叶绿体"),
    QueryCase("B09", "B_paraphrase", "街头行人流量统计和城市公共空间调研", 3, 120, ("m06", "m35"), "同义改写：行人流量统计 <-> 广场人流十分钟抽样/公共空间调查"),
    QueryCase("B10", "B_paraphrase", "湖水发绿变浑浊、水质恶化的检测指标", 3, 120, ("m28", "m07"), "同义改写：水质恶化检测 <-> 湖水富营养化指标/溶解氧"),

    # Category C: Cross-day recall & evidence competition at Day 3 tick 120
    QueryCase("C01", "C_crossday", "昨天有没有去看那个校园拍照展览", 3, 120, ("m31", "m13"), "跨日亲历：确认第2天实际参加过摄影展"),
    QueryCase("C02", "C_crossday", "周四晚上方老师在教学楼讲什么主题", 3, 120, ("m32",), "跨日告示：召回第2天讲座告示而非第3天未看清闲聊"),
    QueryCase("C03", "C_crossday", "早上起来有什么热粥或者早点可以吃", 3, 120, ("m01", "m02", "m22", "m37", "m44"), "跨日早点：多日早餐召回"),
    QueryCase("C04", "C_crossday", "之前在湖边找树叶和植物辨认的资料", 3, 120, ("m05", "m16"), "跨日检索：召回第1天植物课程与图鉴"),
    QueryCase("C05", "C_crossday", "周六下午带着最近读的书去哪里碰头", 3, 120, ("m14",), "跨日告示：召回第1天读书会时间地点"),
    QueryCase("C06", "C_crossday", "调研记录里怎么区分亲眼所见和主观猜测", 3, 120, ("m08",), "跨日课程：召回第1天校园田野笔记"),
    QueryCase("C07", "C_crossday", "昨天中午在食堂吃的那份牛肉盖饭", 3, 120, ("m29",), "跨日亲历 vs 第3天听说：召回第2天亲历土豆牛腩饭"),
    QueryCase("C08", "C_crossday", "之前用队列写过一个算最优换乘的程序题", 3, 120, ("m04", "m19"), "跨日课程与自习：召回第1天数据结构"),
    QueryCase("C09", "C_crossday", "以前在图书馆借过哪本关于水体采样的书", 3, 120, ("m34",), "跨日阅读：召回第2天湖泊生态与水质采样实务"),
    QueryCase("C10", "C_crossday", "前两天诗歌课上老师讲的日常表达和诗集", 3, 120, ("m09", "m17"), "跨日文学：召回第1天现代诗课程与读物"),
]


# ---------------------------------------------------------------------------
# 3. Auto-download BGE ONNX model & Pure-Python WordPiece Tokenizer
# ---------------------------------------------------------------------------
def ensure_model_files() -> Tuple[Path, Path]:
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    vocab_path = MODEL_DIR / "vocab.txt"
    onnx_path = MODEL_DIR / "model.onnx"
    # Bypass proxy env vars for domestic mirror direct download
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    if not vocab_path.exists() or vocab_path.stat().st_size < 10_000:
        print(f"Downloading vocab.txt from {VOCAB_URL} ...")
        with opener.open(VOCAB_URL, timeout=60) as resp, open(vocab_path, "wb") as f:
            f.write(resp.read())
    if not onnx_path.exists() or onnx_path.stat().st_size < 10_000_000:
        print(f"Downloading model.onnx from {ONNX_URL} ...")
        with opener.open(ONNX_URL, timeout=180) as resp, open(onnx_path, "wb") as f:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                f.write(chunk)
    return vocab_path, onnx_path


class BertWordPieceTokenizer:
    """Minimal deterministic BERT WordPiece tokenizer for Chinese + ASCII."""

    def __init__(self, vocab_path: Path):
        self.vocab: Dict[str, int] = {}
        with open(vocab_path, "r", encoding="utf-8") as f:
            for idx, line in enumerate(f):
                self.vocab[line.rstrip("\r\n")] = idx
        self.cls_id = self.vocab["[CLS]"]
        self.sep_id = self.vocab["[SEP]"]
        self.unk_id = self.vocab["[UNK]"]
        self.pad_id = self.vocab["[PAD]"]

    @staticmethod
    def _is_cjk(ch: str) -> bool:
        cp = ord(ch)
        return (
            0x4E00 <= cp <= 0x9FFF
            or 0x3400 <= cp <= 0x4DBF
            or 0x20000 <= cp <= 0x2A6DF
            or 0xF900 <= cp <= 0xFAFF
        )

    @staticmethod
    def _is_punct(ch: str) -> bool:
        cp = ord(ch)
        if (33 <= cp <= 47) or (58 <= cp <= 64) or (91 <= cp <= 96) or (123 <= cp <= 126):
            return True
        return ch in "，。！？、；：“”‘’（）《》【】·—…"

    def _basic_tokenize(self, text: str) -> List[str]:
        out: List[str] = []
        buf: List[str] = []
        for ch in text.lower():
            if ch.isspace():
                if buf:
                    out.append("".join(buf))
                    buf = []
            elif self._is_cjk(ch) or self._is_punct(ch):
                if buf:
                    out.append("".join(buf))
                    buf = []
                out.append(ch)
            else:
                buf.append(ch)
        if buf:
            out.append("".join(buf))
        return out

    def _wordpiece(self, token: str) -> List[int]:
        if token in self.vocab:
            return [self.vocab[token]]
        ids: List[int] = []
        start = 0
        n = len(token)
        while start < n:
            end = n
            cur_id = None
            while start < end:
                sub = token[start:end]
                if start > 0:
                    sub = "##" + sub
                if sub in self.vocab:
                    cur_id = self.vocab[sub]
                    break
                end -= 1
            if cur_id is None:
                return [self.unk_id]
            ids.append(cur_id)
            start = end
        return ids

    def encode_batch(self, texts: Sequence[str], max_len: int = 128) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        batch_ids: List[List[int]] = []
        for text in texts:
            ids = [self.cls_id]
            for tok in self._basic_tokenize(text):
                ids.extend(self._wordpiece(tok))
                if len(ids) >= max_len - 1:
                    break
            ids = ids[: max_len - 1] + [self.sep_id]
            batch_ids.append(ids)
        seq_len = max(len(x) for x in batch_ids)
        input_ids = np.full((len(batch_ids), seq_len), self.pad_id, dtype=np.int64)
        attention_mask = np.zeros((len(batch_ids), seq_len), dtype=np.int64)
        token_type_ids = np.zeros((len(batch_ids), seq_len), dtype=np.int64)
        for i, ids in enumerate(batch_ids):
            input_ids[i, : len(ids)] = ids
            attention_mask[i, : len(ids)] = 1
        return input_ids, attention_mask, token_type_ids


class BgeOnnxEmbedder:
    def __init__(self, vocab_path: Path, onnx_path: Path):
        self.tokenizer = BertWordPieceTokenizer(vocab_path)
        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
        self.session = ort.InferenceSession(str(onnx_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])
        self.input_names = {inp.name for inp in self.session.get_inputs()}

    def encode(self, texts: Sequence[str]) -> np.ndarray:
        input_ids, attention_mask, token_type_ids = self.tokenizer.encode_batch(texts)
        feeds = {"input_ids": input_ids, "attention_mask": attention_mask}
        if "token_type_ids" in self.input_names:
            feeds["token_type_ids"] = token_type_ids
        outputs = self.session.run(None, feeds)
        # BGE-v1.5 uses CLS token pooling + L2 normalization
        cls_emb = outputs[0][:, 0, :]
        norms = np.linalg.norm(cls_emb, axis=1, keepdims=True)
        return cls_emb / np.maximum(norms, 1e-12)


# ---------------------------------------------------------------------------
# 4. Ranking functions (exact parity with server/retrieval/memoryRanker.ts)
# ---------------------------------------------------------------------------
def tokenize_bm25(text: str) -> List[str]:
    tokens: List[str] = []
    normalized = text.lower()
    for word in re.findall(r"[a-z0-9_]+", normalized):
        tokens.append(word)
    for run in re.findall(r"[\u4e00-\u9fff]+", normalized):
        chars = list(run)
        for i, ch in enumerate(chars):
            tokens.append(ch)
            if i + 1 < len(chars):
                tokens.append(ch + chars[i + 1])
    return tokens


def compute_bm25_scores(query_tokens: List[str], doc_tokens_list: List[List[str]]) -> List[float]:
    n = len(doc_tokens_list)
    if n == 0 or not query_tokens:
        return [0.0] * n
    unique_query = list(dict.fromkeys(query_tokens))
    df: Dict[str, int] = {}
    doc_tfs: List[Dict[str, int]] = []
    for tokens in doc_tokens_list:
        tf: Dict[str, int] = {}
        for tok in tokens:
            tf[tok] = tf.get(tok, 0) + 1
        for tok in tf:
            df[tok] = df.get(tok, 0) + 1
        doc_tfs.append(tf)
    total_len = sum(len(d) for d in doc_tokens_list)
    avgdl = total_len / n if total_len > 0 else 1.0

    raw: List[float] = []
    for tokens, tf in zip(doc_tokens_list, doc_tfs):
        dl = len(tokens)
        score = 0.0
        for term in unique_query:
            freq = tf.get(term, 0)
            if freq == 0:
                continue
            doc_freq = df.get(term, 0)
            idf = math.log(1.0 + (n - doc_freq + 0.5) / (doc_freq + 0.5))
            denom = freq + BM25_K1 * (1.0 - BM25_B + BM25_B * (dl / avgdl))
            score += idf * ((freq * (BM25_K1 + 1.0)) / denom)
        raw.append(score)

    max_score = max(raw)
    if max_score <= 0:
        return [0.0] * n
    return [s / max_score for s in raw]


def recency_score(item: MemoryItem, eval_day: int, eval_tick: int) -> float:
    cur_slot = (eval_day - 1) * TICKS_PER_DAY + eval_tick
    cand_slot = (item.day - 1) * TICKS_PER_DAY + item.tick
    delta_hours = max(0, cur_slot - cand_slot) / 6.0
    return 0.5 ** (delta_hours / HALF_LIFE_HOURS)


def normalize_cosines(cosines: np.ndarray) -> List[float]:
    # Min-max normalize within the candidate pool to match BM25 [0, 1] dynamic range
    lo = float(np.min(cosines))
    hi = float(np.max(cosines))
    if hi - lo <= 1e-9:
        return [0.0] * len(cosines)
    return [float((c - lo) / (hi - lo)) for c in cosines]


def rank_baseline(corpus: Sequence[MemoryItem]) -> List[MemoryItem]:
    return sorted(corpus, key=lambda x: (x.priority, -x.day, -x.tick))


def rank_by_relevance(
    corpus: Sequence[MemoryItem],
    relevances: Sequence[float],
    eval_day: int,
    eval_tick: int,
) -> List[MemoryItem]:
    scored = []
    for item, rel in zip(corpus, relevances):
        rec = recency_score(item, eval_day, eval_tick)
        score = W_REL * rel + W_REC * rec + W_IMP * item.importance
        scored.append((score, item))
    scored.sort(key=lambda pair: (-round(pair[0], 9), pair[1].priority, -pair[1].day, -pair[1].tick))
    return [item for _, item in scored]


# ---------------------------------------------------------------------------
# 5. IR Evaluation Metrics (Recall@K, Hit@K, MRR@K, NDCG@K)
# ---------------------------------------------------------------------------
def evaluate_ranking(ranked: Sequence[MemoryItem], relevant_ids: Sequence[str], k: int = TOP_K) -> Dict[str, float]:
    rel_set = set(relevant_ids)
    top = [m.id for m in ranked[:k]]
    hits = [1 if mid in rel_set else 0 for mid in top]
    recall = sum(hits) / len(rel_set) if rel_set else 0.0
    hit_at_k = 1.0 if sum(hits) > 0 else 0.0
    mrr = 0.0
    for idx, h in enumerate(hits, start=1):
        if h:
            mrr = 1.0 / idx
            break
    dcg = sum(h / math.log2(idx + 1) for idx, h in enumerate(hits, start=1))
    ideal_hits = [1] * min(k, len(rel_set))
    idcg = sum(1.0 / math.log2(idx + 1) for idx in range(1, len(ideal_hits) + 1))
    ndcg = dcg / idcg if idcg > 0 else 0.0
    return {"recall@6": recall, "hit@6": hit_at_k, "mrr@6": mrr, "ndcg@6": ndcg}


def aggregate(rows: Sequence[Dict[str, float]]) -> Dict[str, float]:
    keys = ["recall@6", "hit@6", "mrr@6", "ndcg@6", "latency_ms"]
    return {k: round(sum(r[k] for r in rows) / len(rows), 4) for k in keys}


def main() -> None:
    vocab_path, onnx_path = ensure_model_files()
    embedder = BgeOnnxEmbedder(vocab_path, onnx_path)

    # Pre-tokenize corpus for BM25 and pre-encode corpus for Embedding (as in production memory store)
    doc_tokens = [tokenize_bm25(m.text) for m in CORPUS]
    t0 = time.perf_counter()
    corpus_embs = embedder.encode([m.text for m in CORPUS])
    corpus_encode_ms = (time.perf_counter() - t0) * 1000.0

    # Warm up ONNX session once
    _ = embedder.encode([BGE_QUERY_PREFIX + "热身查询"])

    strategies = ["baseline", "hybrid-bm25", "hybrid-embedding", "hybrid-dual"]
    per_strategy: Dict[str, List[Dict[str, float]]] = {s: [] for s in strategies}
    by_cat: Dict[str, Dict[str, List[Dict[str, float]]]] = {
        cat: {s: [] for s in strategies} for cat in ["A_exact", "B_paraphrase", "C_crossday"]
    }
    cases_out = []

    for q in QUERIES:
        # 1. baseline
        t_s = time.perf_counter()
        res_base = rank_baseline(CORPUS)
        lat_base = (time.perf_counter() - t_s) * 1000.0

        # 2. hybrid-bm25
        t_s = time.perf_counter()
        bm25_rel = compute_bm25_scores(tokenize_bm25(q.query), doc_tokens)
        res_bm25 = rank_by_relevance(CORPUS, bm25_rel, q.eval_day, q.eval_tick)
        lat_bm25 = (time.perf_counter() - t_s) * 1000.0

        # 3. hybrid-embedding
        t_s = time.perf_counter()
        q_emb = embedder.encode([BGE_QUERY_PREFIX + q.query])[0]
        cosines = corpus_embs @ q_emb
        emb_rel = normalize_cosines(cosines)
        res_emb = rank_by_relevance(CORPUS, emb_rel, q.eval_day, q.eval_tick)
        lat_emb = (time.perf_counter() - t_s) * 1000.0

        # 4. hybrid-dual (0.5 * BM25 + 0.5 * Embedding)
        t_s = time.perf_counter()
        bm25_rel_d = compute_bm25_scores(tokenize_bm25(q.query), doc_tokens)
        q_emb_d = embedder.encode([BGE_QUERY_PREFIX + q.query])[0]
        emb_rel_d = normalize_cosines(corpus_embs @ q_emb_d)
        dual_rel = [0.5 * b + 0.5 * e for b, e in zip(bm25_rel_d, emb_rel_d)]
        res_dual = rank_by_relevance(CORPUS, dual_rel, q.eval_day, q.eval_tick)
        lat_dual = (time.perf_counter() - t_s) * 1000.0

        results_map = {
            "baseline": (res_base, lat_base),
            "hybrid-bm25": (res_bm25, lat_bm25),
            "hybrid-embedding": (res_emb, lat_emb),
            "hybrid-dual": (res_dual, lat_dual),
        }

        case_entry = {
            "id": q.id,
            "category": q.category,
            "query": q.query,
            "relevant_ids": list(q.relevant_ids),
            "note": q.note,
            "strategies": {},
        }
        for s_name, (ranked, lat) in results_map.items():
            m = evaluate_ranking(ranked, q.relevant_ids)
            m["latency_ms"] = lat
            per_strategy[s_name].append(m)
            by_cat[q.category][s_name].append(m)
            case_entry["strategies"][s_name] = {
                "recall@6": round(m["recall@6"], 4),
                "mrr@6": round(m["mrr@6"], 4),
                "ndcg@6": round(m["ndcg@6"], 4),
                "top6_ids": [x.id for x in ranked[:TOP_K]],
                "top3_texts": [x.text[:55] for x in ranked[:3]],
            }
        cases_out.append(case_entry)

    summary = {
        "model": "BAAI/bge-small-zh-v1.5 (Xenova ONNX FP32, 512-dim, CPU)",
        "corpus_size": len(CORPUS),
        "query_count": len(QUERIES),
        "top_k": TOP_K,
        "corpus_encode_ms": round(corpus_encode_ms, 2),
        "overall": {s: aggregate(per_strategy[s]) for s in strategies},
        "by_category": {
            cat: {s: aggregate(by_cat[cat][s]) for s in strategies}
            for cat in ["A_exact", "B_paraphrase", "C_crossday"]
        },
    }

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with open(OUT_DIR / "summary.json", "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    with open(OUT_DIR / "case_comparisons.json", "w", encoding="utf-8") as f:
        json.dump(cases_out, f, ensure_ascii=False, indent=2)

    with open(OUT_DIR / "metrics.csv", "w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["scope", "strategy", "recall@6", "hit@6", "mrr@6", "ndcg@6", "latency_ms"])
        for s in strategies:
            row = summary["overall"][s]
            writer.writerow(["overall", s, row["recall@6"], row["hit@6"], row["mrr@6"], row["ndcg@6"], row["latency_ms"]])
        for cat in ["A_exact", "B_paraphrase", "C_crossday"]:
            for s in strategies:
                row = summary["by_category"][cat][s]
                writer.writerow([cat, s, row["recall@6"], row["hit@6"], row["mrr@6"], row["ndcg@6"], row["latency_ms"]])

    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

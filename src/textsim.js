'use strict';
// 논문 제목·초록용 간단한 텍스트 분석 (외부 라이브러리 없이)
//  - TF-IDF 벡터 + 코사인 유사도
//  - k-means 로 주제 묶기, 묶음마다 대표 단어(라벨) 뽑기
// 영어 텍스트 기준. 숫자·짧은 단어·흔한 단어(불용어)는 뺀다.

const STOP = new Set(`a an the of for and or in on at to from by with without via into onto over under using use used
based towards toward through across between among is are was were be been being this that these those it its we our
their they them his her can could may might will would should must not no yes than then also such as more most less
least very much many few each every all any both either neither one two three new novel approach approaches method
methods paper papers study studies propose proposed proposes present presents show shows shown result results
results evaluation evaluate evaluated performance efficient efficiently effective effectively improve improved
improving improvement towards large scale scalable system systems framework frameworks problem problems analysis
case work works design designing designed implementation implement implemented via up down out off about how what
when where which who whom why while do does did done make makes making making high low fast faster better best good
first second end end-to-end real world real-world model models data learning
algorithm algorithms task tasks computer computing compute computation error errors time times cost costs existing
technique techniques application applications challenge challenges overhead overheads achieve achieves achieving
compared compare comparison state art key support supports supported provide provides providing enable enables
enabling address addresses however significantly significant up to across within thus therefore further while
yet still often widely recent recently emerging modern current today important critical various variety different
which whose number set sets level levels type types way ways part parts form forms order lead leads require
requires required requirement requirements need needs given known able ability allow allows key-value prior
practical practice demonstrate demonstrates achieve outperform outperforms baseline baselines solution solutions
research technique opportunity opportunities insight insights benefit benefits limited limitation limitations
result resulting reduce reduces reducing increase increases increasing average speedup speedups factor`.split(/\s+/).filter(Boolean));
// 마지막 줄의 model/data/learning 은 분야 전체에 너무 흔해서 라벨에서 빼려는 것 (토큰에는 남김)
const LABEL_STOP = new Set(['model', 'models', 'data', 'learning', 'large', 'system', 'systems']);
['model', 'models', 'data', 'learning', 'large', 'scale', 'system', 'systems'].forEach((w) => STOP.delete(w));

function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith('sses')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

/** 텍스트 → 단어 + 두 단어 묶음(bigram) */
function tokens(text) {
  const words = String(text || '').toLowerCase()
    .replace(/[‐-―]/g, '-')
    .match(/[a-z][a-z0-9+#-]*[a-z0-9+#]|[a-z]/g) || [];
  const out = [];
  let prev = null;
  for (const raw of words) {
    const w = stem(raw.replace(/-+/g, '-'));
    if (w.length < 2 || STOP.has(w) || STOP.has(raw) || /^\d/.test(w)) { prev = null; continue; }
    out.push(w);
    if (prev) out.push(`${prev} ${w}`);
    prev = w;
  }
  return out;
}

/** 문서 목록 → TF-IDF 희소 벡터(Map) 목록. idf 는 이 목록 기준 */
function tfidf(docs, { minDf = 1, maxDfRatio = 0.5 } = {}) {
  const toks = docs.map(tokens);
  const df = new Map();
  for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) || 0) + 1);
  const n = docs.length;
  const idf = new Map();
  for (const [w, c] of df) {
    if (c < minDf || c / n > maxDfRatio) continue;
    idf.set(w, Math.log((n + 1) / (c + 1)) + 1);
  }
  const vecs = toks.map((t) => {
    const tf = new Map();
    for (const w of t) if (idf.has(w)) tf.set(w, (tf.get(w) || 0) + (w.includes(' ') ? 1.5 : 1)); // 두 단어 묶음에 가중치
    const v = new Map();
    let norm = 0;
    for (const [w, c] of tf) { const x = (1 + Math.log(c)) * idf.get(w); v.set(w, x); norm += x * x; }
    norm = Math.sqrt(norm) || 1;
    for (const [w, x] of v) v.set(w, x / norm);
    return v;
  });
  return { vecs, idf };
}

function cosine(a, b) {
  let s = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const [w, x] of small) { const y = big.get(w); if (y) s += x * y; }
  return s;
}

/** 주제(query)와 문서들의 유사도. 겹치는 핵심 단어도 함께 돌려준다 */
function rankBySimilarity(query, docs) {
  const { vecs } = tfidf([query, ...docs], { maxDfRatio: 0.9 });
  const q = vecs[0];
  return docs.map((_, i) => {
    const v = vecs[i + 1];
    const shared = [...q.keys()].filter((w) => v.has(w) && !w.includes(' ')).sort((x, y) => v.get(y) - v.get(x));
    return { index: i, score: cosine(q, v), shared: shared.slice(0, 4) };
  }).sort((x, y) => y.score - x.score);
}

// 결정적인 난수 (같은 입력이면 같은 묶음 결과)
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 1e9) / 1e9; };
}

/** k-means 로 주제 묶기 (코사인 거리, k-means++ 시작) */
function cluster(texts, { k: kWanted, seed = 7, iterations = 30 } = {}) {
  const n = texts.length;
  if (!n) return [];
  const { vecs } = tfidf(texts, { minDf: 2, maxDfRatio: 0.3 });
  const k = Math.max(1, Math.min(kWanted || Math.round(Math.sqrt(n / 2.5)), 12, n));
  const rand = rng(seed + n);
  const centers = [new Map(vecs[Math.floor(rand() * n)])];
  while (centers.length < k) { // k-means++
    const d = vecs.map((v) => 1 - Math.max(...centers.map((c) => cosine(v, c))));
    const sum = d.reduce((a, b) => a + b, 0) || 1;
    let r = rand() * sum;
    let idx = 0;
    while (idx < n - 1 && (r -= d[idx]) > 0) idx++;
    centers.push(new Map(vecs[idx]));
  }
  let assign = new Array(n).fill(-1);
  for (let it = 0; it < iterations; it++) {
    let moved = 0;
    const next = vecs.map((v, i) => {
      let best = 0;
      let bestS = -1;
      centers.forEach((c, j) => { const s = cosine(v, c); if (s > bestS) { bestS = s; best = j; } });
      if (best !== assign[i]) moved++;
      return best;
    });
    assign = next;
    for (let j = 0; j < k; j++) { // 중심 다시 계산
      const c = new Map();
      let cnt = 0;
      assign.forEach((a, i) => { if (a !== j) return; cnt++; for (const [w, x] of vecs[i]) c.set(w, (c.get(w) || 0) + x); });
      if (!cnt) continue;
      let norm = 0;
      for (const [w, x] of c) norm += (x / cnt) ** 2;
      norm = Math.sqrt(norm) || 1;
      const m = new Map();
      for (const [w, x] of c) { const y = x / cnt / norm; if (y > 0.005) m.set(w, y); }
      centers[j] = m;
    }
    if (!moved) break;
  }
  // 라벨: 묶음 안에서 많이 쓰이고 다른 묶음에선 덜 쓰이는 단어
  const globalMean = new Map();
  for (const v of vecs) for (const [w, x] of v) globalMean.set(w, (globalMean.get(w) || 0) + x / n);
  const groups = [];
  for (let j = 0; j < k; j++) {
    const members = assign.map((a, i) => (a === j ? i : -1)).filter((i) => i >= 0);
    if (!members.length) continue;
    const score = [...centers[j]].map(([w, x]) => [w, (x - (globalMean.get(w) || 0) * 0.6) * (w.includes(' ') ? 1.6 : 1)])
      .filter(([w]) => !LABEL_STOP.has(w))
      .sort((a, b) => b[1] - a[1]);
    const label = [];
    for (const [w] of score) {
      if (label.length >= 3) break;
      if (label.some((l) => l.includes(w) || w.includes(l))) continue; // "kv cache" 가 있으면 "cache" 생략
      label.push(w);
    }
    groups.push({ label, members });
  }
  return groups.sort((a, b) => b.members.length - a.members.length);
}

module.exports = { tokens, tfidf, cosine, rankBySimilarity, cluster };

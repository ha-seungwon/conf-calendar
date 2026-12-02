'use strict';
// 논문 데이터 (Semantic Scholar 공개 API, 키 없이 사용) — 메인 프로세스 전용
//  - 지난 학회 발표 논문 → 주제 묶음(cluster)
//  - 연구 주제 → 비슷한 논문(baseline 후보) 추천
// 키 없는 요청은 자주 "잠시 후 다시"(429)가 나서 기다렸다가 다시 시도하고, 결과는 캐시한다.
// 보내는 정보: 학회 이름·연도, 또는 사용자가 입력한 연구 주제 문구뿐 (다른 개인 정보 없음)
const { app, ipcMain, net } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');
const { cluster, rankBySimilarity, tokens } = require('./textsim');

const API = 'https://api.semanticscholar.org/graph/v1/paper/search/bulk';
const FIELDS = 'title,year,venue,citationCount,abstract,url,externalIds';
const UA = 'conf-calendar (desktop app)';
const cacheDir = () => path.join(app.getPath('userData'), 'papers');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cacheGet(key, maxAgeMs) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(cacheDir(), `${key}.json`), 'utf8'));
    if (maxAgeMs && Date.now() - j.savedAt > maxAgeMs) return null;
    return j.value;
  } catch { return null; }
}
async function cacheSet(key, value) {
  await fs.mkdir(cacheDir(), { recursive: true });
  await fs.writeFile(path.join(cacheDir(), `${key}.json`), JSON.stringify({ savedAt: Date.now(), value }), 'utf8');
}
const hashKey = (...parts) => crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);

async function s2(params, onWait) {
  const url = `${API}?${new URLSearchParams({ fields: FIELDS, ...params })}`;
  for (let attempt = 0; attempt < 7; attempt++) {
    const res = await net.fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
    if (res.status === 429 || res.status >= 500) {
      const wait = Math.min(20000, 1500 * 2 ** attempt) + Math.floor(Math.random() * 800);
      if (onWait) onWait(attempt + 1);
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new Error(`Semantic Scholar 응답 ${res.status}`);
    return res.json();
  }
  throw new Error('Semantic Scholar가 지금 바빠요. 1~2분 뒤에 다시 시도해 주세요.');
}

const slim = (p) => ({
  id: p.paperId, title: String(p.title || '').slice(0, 400), abstract: String(p.abstract || '').slice(0, 3000),
  year: p.year || null, venue: String(p.venue || '').slice(0, 200), cites: Number(p.citationCount) || 0,
  url: typeof p.url === 'string' && p.url.startsWith('https://') ? p.url : (p.paperId ? `https://www.semanticscholar.org/paper/${p.paperId}` : ''),
  doi: p.externalIds && p.externalIds.DOI ? String(p.externalIds.DOI) : '',
  arxiv: p.externalIds && p.externalIds.ArXiv ? String(p.externalIds.ArXiv) : '',
});

/** 학회·연도 발표 논문 (학회 이름 후보를 차례로 시도) */
async function venuePapers({ names, year }, onWait) {
  const key = `venue-${hashKey(names.join('|'), year)}`;
  const cached = await cacheGet(key, 30 * 86400000); // 지난 학회 논문은 잘 안 바뀜 → 30일
  if (cached) return { ...cached, cached: true };
  for (const venue of names) {
    const all = [];
    let token = '';
    do {
      const d = await s2({ query: '', venue, year: String(year), ...(token ? { token } : {}) }, onWait);
      all.push(...(d.data || []).map(slim));
      token = d.token || '';
    } while (token && all.length < 2000); // 큰 학회(NeurIPS 등)는 2000편까지만
    if (all.length) {
      const value = { venue, year, total: all.length, papers: all };
      await cacheSet(key, value);
      return value;
    }
  }
  return { venue: names[0], year, total: 0, papers: [] };
}

/** 지난 학회 논문을 주제별로 묶기 */
async function venueClusters(req, onWait) {
  const { papers, venue, total, cached } = await venuePapers(req, onWait);
  if (!papers.length) return { venue, total: 0, clusters: [] };
  const groups = cluster(papers.map((p) => `${p.title}. ${p.abstract}`));
  const clusters = groups.map((g) => ({
    label: g.label,
    size: g.members.length,
    papers: g.members.map((i) => papers[i]).sort((a, b) => b.cites - a.cites).slice(0, 40)
      .map(({ abstract, ...rest }) => rest), // 화면엔 초록 없이
  }));
  return { venue, total, clusters, cached: !!cached };
}

/** 연구 주제 → 비슷한 논문 (baseline 후보) */
async function similarPapers({ topic, fromYear }, onWait) {
  const words = [...new Set(tokens(topic).filter((w) => !w.includes(' ')))].slice(0, 8);
  if (words.length < 1) throw new Error('영어 핵심 단어로 주제를 적어 주세요. 예: LLM serving KV cache memory');
  const key = `topic-${hashKey(words.join(' '), fromYear)}`;
  const cached = await cacheGet(key, 86400000); // 하루
  let pool = cached;
  if (!pool) {
    const year = `${fromYear}-`;
    const raw = topic.replace(/[^\w\s+#-]/g, ' ').trim();
    // ① 모든 단어가 들어간 논문(정확), ② 단어 중 하나라도 들어간 논문 중 인용 많은 순(유명한 baseline)
    const [exact, popular] = [
      await s2({ query: raw, year, fieldsOfStudy: 'Computer Science', sort: 'citationCount:desc' }, onWait),
      await s2({ query: words.join(' | '), year, fieldsOfStudy: 'Computer Science', sort: 'citationCount:desc', minCitationCount: '10' }, onWait),
    ];
    const seen = new Set();
    pool = [...(exact.data || []), ...(popular.data || [])].map(slim)
      .filter((p) => p.id && p.title && !seen.has(p.id) && seen.add(p.id));
    await cacheSet(key, pool);
  }
  const ranked = rankBySimilarity(topic, pool.map((p) => `${p.title}. ${p.title}. ${p.abstract}`)); // 제목 가중
  return {
    words,
    results: ranked.slice(0, 25).filter((r) => r.score > 0.02).map((r) => {
      const { abstract, ...p } = pool[r.index];
      return { ...p, score: Math.round(r.score * 1000) / 1000, shared: r.shared, snippet: abstract.slice(0, 260) };
    }),
    pool: pool.length,
    cached: !!cached,
  };
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function setup(getWin) {
  const progress = (id) => (attempt) => {
    const w = getWin();
    if (w && !w.isDestroyed()) w.webContents.send('papers:wait', { id, attempt });
  };
  ipcMain.handle('papers:clusters', (_e, req) => {
    const names = (Array.isArray(req && req.names) ? req.names : []).map((n) => str(n, 200).trim()).filter(Boolean).slice(0, 3);
    const year = Number(req && req.year);
    if (!names.length || !Number.isInteger(year) || year < 1990 || year > 2100) throw new Error('학회 정보가 올바르지 않아요.');
    return venueClusters({ names, year }, progress(str(req.id, 100)));
  });
  ipcMain.handle('papers:similar', (_e, req) => {
    const topic = str(req && req.topic, 500).trim();
    const fromYear = Math.min(2100, Math.max(1990, Number(req && req.fromYear) || 2018));
    if (topic.length < 3) throw new Error('주제를 조금 더 자세히 적어 주세요.');
    return similarPapers({ topic, fromYear }, progress(str(req.id, 100)));
  });
}

module.exports = { setup };

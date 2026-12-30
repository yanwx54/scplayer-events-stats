/**
 * 增量同步三大赛事（43 / 33 / 64）的最新战绩，并重建聚合数据库。
 *
 * 用法：
 *   node scripts/sync.mjs            # 增量（默认）
 *   node scripts/sync.mjs --full     # 全量重抓
 *   node scripts/sync.mjs --no-build # 只抓数据，不重建数据库
 *
 * 策略：
 *   1. 从 offset 0 开始分页拉取（最新在前），每页与本地已知 match id 比对；
 *      前 REFRESH_WINDOW 条始终重新抓取（覆盖官方对近期记录的修正），
 *      越过窗口后遇到「整页都已存在」即停止 —— 这就是增量边界。
 *   2. 合并时以新抓到的为准（同 id 覆盖），旧数据保留（只增不减 + 近期窗口纠错）。
 *   3. 补抓新出现的选手元数据，下载缺失头像。
 *   4. 重建 public/data/。
 */
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT } from './_paths.mjs';
import { fetchEventViaHtml } from './html-source.mjs';
import { createBrowserSession } from './browser-session.mjs';

// Node 16 兼容：全局 fetch 是 Node 18+ 才有的。服务器（Ubuntu 18.04 / Node 16.20.2）
// 必须用 `node --experimental-fetch` 启动，否则这里给出明确提示而不是晦涩的 ReferenceError。
if (typeof globalThis.fetch !== 'function') {
  console.error(
    '✗ 当前 Node (' + process.version + ') 没有全局 fetch。\n' +
    '  Node 16 请用：node --experimental-fetch scripts/sync.mjs\n' +
    '  （Node 18+ 直接运行即可）'
  );
  process.exit(1);
}

const RAW = path.join(ROOT, 'data', 'raw');
const AVATARS = path.join(ROOT, 'public', 'avatars');
const BASE = 'https://eloboard.com';
const AVATAR_BASE = 'https://eloboard.co.kr/static/';

const EVENTS = [43, 33, 64];
const PAGE = 200;
const REFRESH_WINDOW = 400;   // 每次强制重抓的最新条数（纠错窗口）
const MAX_PAGES = 120;        // 安全上限（单赛事最多 24000 条）

const argv = new Set(process.argv.slice(2));
const FULL = argv.has('--full');
const NO_BUILD = argv.has('--no-build');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);

async function exists(p) { try { await stat(p); return true; } catch { return false; } }

let browser = null;

async function closeBrowser() {
  if (!browser) return;
  try {
    await browser.close();
  } catch {
    /* ignore */
  }
  browser = null;
}

async function getJson(url, tries = 4) {
  if (browser) return browser.getJson(url, tries);
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return { data: await r.json(), total: Number(r.headers.get('x-total-count') || 0) };
    } catch (e) {
      if (i === tries) throw e;
      await sleep(700 * i);
    }
  }
}

/**
 * 探测 /api 是否可直连。2026-12-22 起官方加了 Turnstile 访问验证，
 * 服务器直连会 403，此时改用浏览器会话（经代理过验证后从页面上下文 fetch）。
 */
async function probeNativeApi() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(`${BASE}/api/matches?event_id=43&limit=1&offset=0`, {
      headers: { accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await r.arrayBuffer();
    return null;
  } catch (e) {
    return e;
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(p, fallback) {
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fallback; }
}

/* ---------- 单赛事增量同步 ---------- */
async function syncEvent(eventId) {
  const file = path.join(RAW, `event-${eventId}.json`);
  let rawText = '';
  try { rawText = await readFile(file, 'utf8'); } catch { /* 首次运行，无本地缓存 */ }
  const existing = FULL ? [] : (() => { try { return JSON.parse(rawText); } catch { return []; } })();
  const known = new Set(existing.map((m) => m.id));

  const fresh = [];
  let total = 0, pages = 0;
  for (let offset = 0; pages < MAX_PAGES; pages++) {
    const { data, total: t } = await getJson(`${BASE}/api/matches?event_id=${eventId}&limit=${PAGE}&offset=${offset}`);
    if (t) total = t;
    if (!Array.isArray(data) || data.length === 0) break;
    fresh.push(...data);
    offset += PAGE;
    // 越过纠错窗口后，整页都是已知数据 → 到达增量边界
    if (!FULL && offset >= REFRESH_WINDOW && data.every((m) => known.has(m.id))) break;
    if (offset >= total) break;
    await sleep(120);
  }

  // 合并：新抓到的覆盖同 id 旧记录
  const map = new Map();
  for (const m of existing) map.set(m.id, m);
  for (const m of fresh) map.set(m.id, m);
  const merged = [...map.values()].sort(
    (a, b) => (b.played_on || '').localeCompare(a.played_on || '') || b.id - a.id
  );

  const added = merged.reduce((n, m) => n + (known.has(m.id) ? 0 : 1), 0);
  const removed = existing.length + added - merged.length;

  // 内容比对：即使条数不变，官方修正某条记录也应算作变更
  const nextText = JSON.stringify(merged);
  const changed = nextText !== rawText;

  if (changed) {
    await mkdir(RAW, { recursive: true });
    await writeFile(file, nextText);
  }
  return { eventId, before: existing.length, after: merged.length, added, removed, changed, officialTotal: total, pages: pages + 1 };
}

/* ---------- 网页兜底：/api/* 403 时改从服务端渲染页面抓 ---------- */
async function syncEventHtml(eventId) {
  const file = path.join(RAW, `event-${eventId}.json`);
  let rawText = '';
  try { rawText = await readFile(file, 'utf8'); } catch { /* 首次运行 */ }
  const existing = (() => { try { return JSON.parse(rawText); } catch { return []; } })();
  const lastDate = existing.reduce((a, m) => (m.played_on && m.played_on > a ? m.played_on : a), '');

  const players = await readJson(path.join(RAW, 'players.json'), {});
  const raceById = new Map();
  for (const p of Object.values(players)) if (p.main_race) raceById.set(Number(p.id), p.main_race);

  const { matches: fresh, fetched, boardRows, newest } = await fetchEventViaHtml(eventId, { lastDate, raceById });

  const map = new Map();
  for (const m of existing) map.set(m.id, m);
  let added = 0;
  for (const m of fresh) {
    if (!map.has(m.id)) added++;
    map.set(m.id, m);
  }
  const merged = [...map.values()].sort(
    (a, b) => (b.played_on || '').localeCompare(a.played_on || '') || b.id - a.id
  );

  const nextText = JSON.stringify(merged);
  const changed = nextText !== rawText;
  if (changed) {
    await mkdir(RAW, { recursive: true });
    await writeFile(file, nextText);
  }
  return {
    eventId,
    before: existing.length,
    after: merged.length,
    added,
    removed: 0,
    changed,
    officialTotal: 0,
    pages: fetched,
    mode: 'html',
    lastDate,
    boardRows,
    newest,
  };
}

/* ---------- 拉取全量选手列表 ---------- */
/**
 * 官方 /api/players/{id} 详情接口已不稳定：对相当一部分 id（含当红选手）稳定返回 500。
 * 列表接口 /api/players?limit=&offset= 正常，一次能拿全（实测 1267 人 / 7 页），
 * 字段与详情接口一致（name / main_race / elo / thumb_url / soop_id / college_id 齐全），
 * 因此改为「列表为主 + 详情兜底」。
 */
async function fetchPlayerList() {
  const list = new Map();
  let total = 0, pages = 0;
  for (let offset = 0; pages < MAX_PAGES; pages++) {
    const { data, total: t } = await getJson(`${BASE}/api/players?limit=${PAGE}&offset=${offset}`);
    if (t) total = t;
    if (!Array.isArray(data) || data.length === 0) break;
    for (const p of data) list.set(p.id, p);
    offset += PAGE;
    if (offset >= total) break;
    await sleep(120);
  }
  return { list, total };
}

/* ---------- 战队（college）id → 名称 ---------- */
/**
 * 列表接口 /api/players 只给 college_id，college_name 恒为 null（实测 0/200 非空）；
 * 真实战队名只在详情接口 /api/players/{id} 里，但它对不少 id 稳定 500，不能当主路径。
 * /api/colleges 一次就返回全部战队（实测 13 支，字段 id/name/image_path/...），
 * 用它把 college_id 解析成名称即可 —— 稳定、只要 1 个请求。
 */
async function fetchColleges() {
  const map = new Map();
  try {
    const { data } = await getJson(`${BASE}/api/colleges`);
    if (Array.isArray(data)) for (const c of data) map.set(c.id, c.name);
    console.log(`  战队列表：官方 ${map.size} 支`);
  } catch (e) {
    console.warn(`  ⚠ 战队列表接口失败（${e.message}），沿用已有 college_name`);
  }
  return map;
}

/* ---------- 刷新选手元数据 ---------- */
async function syncPlayers(allMatches) {
  const file = path.join(RAW, 'players.json');
  const players = await readJson(file, {});
  const tracked = new Set();
  for (const m of allMatches) for (const p of m.participants) tracked.add(p.player_id);

  let list = new Map();
  let listOk = true;
  try {
    ({ list } = await fetchPlayerList());
    console.log(`  选手列表：官方 ${list.size} 人`);
  } catch (e) {
    listOk = false;
    console.warn(`  ⚠ 选手列表接口失败（${e.message}），沿用本地 players.json`);
  }

  // 列表接口整体不可用时（如 /api/* 全被 403），逐 id 详情同样会失败，
  // 没必要对着几十个 id 连续报错，直接保留本地元数据。
  if (!listOk) {
    return { total: Object.keys(players).length, tracked: tracked.size, refreshed: [], unresolved: 0 };
  }

  // 用列表接口刷新「所有在册选手」，而不只是新增的。
  // 只补新增会导致两个问题：
  //   ① 生涯战绩（wins/losses/last_played_on/elo）长期不更新，越来越旧；
  //   ② 早期用详情接口抓的条目缺 college_name（详情接口只给 college_id），
  //      于是 build-db 的 `college: raw.college_name || null` 只能写成 null，战队名整片丢失。
  // 列表接口 7 页就能拿全 1267 人，每天全量刷新成本可忽略。
  const refreshed = [];
  const missing = [];
  const colleges = await fetchColleges();
  for (const id of [...tracked].sort((a, b) => a - b)) {
    const p = list.get(id);
    if (p) {
      // 列表接口不带 college_name，用 /api/colleges 的 id→名称补齐；
      // 补不到时保留原值，绝不能把已知战队名冲成 null
      if (!p.college_name && p.college_id != null && colleges.has(p.college_id)) {
        p.college_name = colleges.get(p.college_id);
      }
      const prev = players[id];
      if (!p.college_name && prev && prev.college_name && prev.college_id === p.college_id) {
        p.college_name = prev.college_name;
      }
      if (JSON.stringify(prev) !== JSON.stringify(p)) refreshed.push(`${p.name}(${id})`);
      players[id] = p;
    } else {
      missing.push(id);
    }
  }

  // 列表未覆盖的（如女子组等不在默认列表里的选手）退回详情接口；已有数据且不在列表里的保持原样
  let unresolved = 0;
  for (const id of missing) {
    if (players[id]) continue;
    try {
      const { data } = await getJson(`${BASE}/api/players/${id}`);
      players[id] = data;
      refreshed.push(`${data.name}(${id})`);
    } catch (e) {
      unresolved++;
      console.warn(`   选手 ${id} 详情接口失败（${e.message}），跳过（构建时会用比赛记录兜底）`);
    }
    await sleep(80);
  }

  if (refreshed.length) await writeFile(file, JSON.stringify(players));
  return { total: Object.keys(players).length, tracked: tracked.size, refreshed, unresolved };
}

/* ---------- 补下载头像 ---------- */
async function syncAvatars() {
  const players = await readJson(path.join(RAW, 'players.json'), {});
  await mkdir(AVATARS, { recursive: true });
  const added = [];
  for (const p of Object.values(players)) {
    if (!p.thumb_url) continue;
    const dest = path.join(AVATARS, `${p.id}.jpg`);
    if (await exists(dest)) continue;
    try {
      const r = await fetch(AVATAR_BASE + p.thumb_url);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      await writeFile(dest, Buffer.from(await r.arrayBuffer()));
      added.push(p.name);
    } catch (e) {
      console.warn(`   头像下载失败 ${p.id}: ${e.message}`);
    }
    await sleep(60);
  }
  return added;
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit' });
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} 退出码 ${code}`))));
  });
}

/* ---------- 主流程 ---------- */
async function main() {
  const t0 = Date.now();
  console.log(`[${new Date().toISOString()}] 开始同步（模式：${FULL ? '全量' : '增量'}）`);

  const probeErr = await probeNativeApi();
  if (probeErr) {
    const proxy = process.env.ELOBOARD_PROXY || '';
    console.log(`  API 直连不可用（${probeErr.message}），启动浏览器通道${proxy ? `（代理 ${proxy}）` : ''}…`);
    browser = await createBrowserSession({ proxy });
    const st = await browser.passGate();
    console.log(`  浏览器已通过访问验证（${st.title || 'EloBoard'}）`);
  }

  const results = [];
  const parserBroken = [];   // 赛程表解析出 0 行的赛事（页面结构疑似又变了）
  for (const e of EVENTS) {
    let r;
    try {
      r = await syncEvent(e);
    } catch (err) {
      if (browser) {
        throw new Error(`赛事 ${e} 浏览器抓取 API 失败：${err.message}`);
      }
      console.warn(`  赛事 ${e}: API 抓取失败（${err.message}），改用网页抓取…`);
      r = await syncEventHtml(e);
    }
    results.push(r);
    const tag = r.changed ? (r.added ? `新增 ${r.added}` : '记录有修正') : '无变化';
    const tail = r.mode === 'html'
      ? `网页兜底 · 抓取 ${r.pages} 天`
      : `官方总数 ${r.officialTotal} · ${r.pages} 页`;
    console.log(`  赛事 ${e}: ${r.before} → ${r.after}（${tag}，纠正/移除 ${r.removed}）· ${tail}`);
    // 网页兜底「抓到 0 天」有两种可能，必须区分开：
    //   a) 官网确实还没新赛程 → 正常，只是没东西可抓
    //   b) 页面结构又变了 → 解析出 0 行，会静默停更（2026-11 就这么停了两个半月）
    // 判据：赛程表是否解析出任何行。解析出 0 行 = 解析失效，要让整轮同步失败而不是假装成功。
    if (r.mode === 'html' && r.pages === 0) {
      if (!r.boardRows) {
        parserBroken.push(e);
        console.error(`    ✗ 赛事 ${e} 赛程表解析出 0 行 —— 页面结构可能又变了（网页兜底已失效）`);
      } else {
        console.log(`    ℹ 赛事 ${e} 已是最新（官网最新赛日 ${r.newest || '?'}，本地 ${r.lastDate || '?'}）`);
      }
    }
  }

  const allMatches = [];
  for (const e of EVENTS) allMatches.push(...await readJson(path.join(RAW, `event-${e}.json`), []));

  const pl = await syncPlayers(allMatches);
  console.log(`  选手元数据：在册 ${pl.total} 人（比赛涉及 ${pl.tracked} 人）${pl.refreshed.length ? `，刷新 ${pl.refreshed.length} 人` : '，无变化'}`);
  if (pl.unresolved) console.log(`  ⚠ ${pl.unresolved} 名选手元数据未取到（已由比赛记录兜底）`);

  const av = await syncAvatars();
  console.log(`  头像：${av.length ? `新增 ${av.length} 张（${av.join('、')}）` : '无新增'}`);

  // 数据无任何变化时跳过重建 —— 避免 index.json 里的 builtAt 时间戳
  // 每天制造一个无意义的提交（否则每日自动化会天天产生空提交噪声）
  const dataChanged = results.some((r) => r.changed) || pl.refreshed.length > 0 || av.length > 0;
  let rebuilt = false;
  if (NO_BUILD) {
    console.log('  跳过重建（--no-build）');
  } else if (!dataChanged) {
    console.log('  数据无变化，跳过数据库重建');
  } else {
    console.log('  重建数据库…');
    await run(process.execPath, [path.join(ROOT, 'scripts', 'build-db.mjs')]);
    rebuilt = true;
  }

  const totalAdded = results.reduce((n, r) => n + r.added, 0);
  const totalRemoved = results.reduce((n, r) => n + r.removed, 0);
  const totalMatches = allMatches.length;
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  console.log('─'.repeat(60));
  console.log(`完成：对局 ${totalMatches}（新增 ${totalAdded}，纠正 ${totalRemoved}）· 选手 ${pl.total} · 耗时 ${secs}s · ${today()}`);
  console.log(`数据库：${rebuilt ? '已重建' : '未变更'} · 数据${dataChanged ? '有更新' : '无更新'}`);
  for (const r of results) {
    const diff = r.officialTotal - r.after;
    if (diff > 0) console.log(`  ⚠ 赛事 ${r.eventId}：本地 ${r.after} 少于官方 ${r.officialTotal}（差 ${diff}），可能需要 --full`);
  }
  // 解析失效要判失败：否则 self-sync 会一路绿灯把旧数据当成功发布出去，
  // 2026-11 的停更就是这样被藏住的。
  await closeBrowser();
  if (parserBroken.length) {
    console.error(`✗ 赛事 ${parserBroken.join('/')} 网页解析失效（赛程表 0 行），本次数据未更新`);
    console.error('  请检查 scripts/html-source.mjs 的 parseBoardRows / parseSections 是否适配了新页面结构');
    console.log('SYNC_FAILED_PARSER');
    process.exit(1);
  }
  console.log('SYNC_OK');
}

main().catch(async (e) => {
  console.error('SYNC_FAILED:', e.message);
  await closeBrowser();
  process.exit(1);
});

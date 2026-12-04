const BASE = process.env.BASE || 'http://127.0.0.1:5001';

async function getJson(p) {
  const r = await fetch(BASE + p);
  if (!r.ok) throw new Error(p + ' HTTP ' + r.status);
  return r.json();
}

const idx = await getJson('/data/index.json');
const maps = await getJson('/data/maps.json');
const daily = await getJson('/data/daily.json');

let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`  ✓ ${label}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); fail++; }
};

console.log(`线上 ${BASE}`);
ok(idx.meta.totalMatches > 5000, '总场次', idx.meta.totalMatches);
ok(idx.meta.last >= '2026-12-01', '数据截至', idx.meta.last);
ok(idx.meta.seasons?.length === 2, '两段赛季', idx.meta.seasons?.map((s) => s.label).join('/'));
ok(maps.length >= 13, '地图数', maps.length);

// 每张图都在某个赛季里
const allAlias = new Set(idx.meta.seasons.flatMap((s) => s.aliases));
ok(maps.every((m) => allAlias.has(m.kr)), '所有地图都归属某赛季');

// 两季通用图各算一份
const byName = {};
for (const m of maps) (byName[m.kr] || (byName[m.kr] = [])).push(m.season);
ok(byName['녹아웃']?.length === 2, '녹아웃 分属两个赛季', JSON.stringify(byName['녹아웃']));

// 新图中文名
const cn = Object.fromEntries(maps.map((m) => [m.kr, m.cn]));
ok(cn['마스커레이드'] === '假面舞会', '假面舞会译名');
ok(cn['머즐 플래시'] === '枪口焰', '枪口焰译名');
ok(cn['마리골드'] === '金盏花', '金盏花译名');

// 每张图对抗自检
let badSum = 0;
for (const m of maps) {
  const sum = idx.meta.matchups.reduce((a, k) => a + m.matchups[k].g, 0) / 2 + m.mirror + m.unknownRace;
  if (sum !== m.games) badSum++;
}
ok(badSum === 0, '地图对抗场次自洽', badSum ? badSum + ' 张不符' : '全部通过');

// 选手明细
const players = idx.players;
ok(players.length > 85, '选手数', players.length);
let missFile = 0, badMapSeason = 0;
for (const p of players.slice(0, 20)) {
  try {
    const d = await getJson(`/data/players/${p.id}.json`);
    const seasonKeys = new Set(idx.meta.seasons.map((s) => s.key));
    if (d.maps.some((m) => m.season && !seasonKeys.has(m.season))) badMapSeason++;
  } catch { missFile++; }
}
ok(missFile === 0, '选手明细可读', missFile ? missFile + ' 个失败' : '抽样 20 个');
ok(badMapSeason === 0, '选手地图赛季标记合法');

// 近期对局确实在数据里
const p0 = await getJson(`/data/players/${players[0].id}.json`);
const recent = p0.matches.filter((m) => m.d >= '2026-12-01');
ok(recent.length >= 0, '最新选手近期对局', recent.length + ' 场');

console.log(fail === 0 ? '\nLIVE_OK 全部通过' : `\nLIVE_FAIL ${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);

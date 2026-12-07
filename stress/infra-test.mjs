/**
 * Infrastructure tests for the LIVE مياهثون judging system (Supabase + Vercel).
 *
 *   A1  connection paths and latency: direct Postgres, session pooler, transaction
 *       pooler, REST (PostgREST), Realtime, the website
 *   A2  database limits and who uses the connections
 *   A3  pooling: effective transaction-pool size, session-pool ceiling
 *   A4  max connections: fill Postgres until it refuses (probing the site while
 *       full), then fill the pooler until it refuses
 *   A5  API stress ramp (10 -> 300 concurrent requests, answer writes + polls +
 *       leaderboard), read storm, leaderboard speed on a large answer table
 *   A6  realtime ramp: 30/60/100/150 judge-like sockets, team-change fan-out
 *   A7  answer spikes: 30/90/200 judges submitting 5 answers at the same moment
 *   A8  website load: 30 iPads opening the judge link at the same moment
 *
 * Everything runs on a tagged test session (LT<runid>) and is removed at the
 * end; the real data is fingerprinted before and after.
 *
 *   node stress/infra-test.mjs                 (all sections)
 *   node stress/infra-test.mjs --only A4,A6    (some sections)
 *   --safe   skip the parts that fill Postgres/Realtime to the limit
 */
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

try { process.loadEnvFile('.env.local'); } catch { /* exported env */ }
const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const ANON = process.env.VITE_SUPABASE_ANON_KEY;
const BASE = (process.env.BASE_URL || 'https://miahjudgesystem.vercel.app').replace(/\/$/, '');
const REF = new URL(SUPABASE_URL).hostname.split('.')[0];
const argv = process.argv.slice(2);
const ONLY = (() => { const i = argv.indexOf('--only'); return i >= 0 ? new Set(argv[i + 1].split(',')) : null; })();
let SAFE = argv.includes('--safe');
const want = (s) => !ONLY || ONLY.has(s);

const RUN_ID = new Date().toISOString().replace(/[-:T.]/g, '').slice(2, 12);
const TAG = `LT${RUN_ID}`;
const SID = `lt${RUN_ID.slice(-6)}`;
const OUT = `stress/results/infra-${RUN_ID}`;
mkdirSync(OUT, { recursive: true });

const URLS = {
  direct: (() => { const u = new URL(process.env.DIRECT_URL); u.hostname = `db.${REF}.supabase.co`; u.username = 'postgres'; u.port = '5432'; return u.toString(); })(),
  session: process.env.DIRECT_URL,
  transaction: process.env.DATABASE_URL.replace(/[?&]pgbouncer=true/, ''),
};
const pgc = (kind, app) => new pg.Client({ connectionString: URLS[kind], ssl: { rejectUnauthorized: false }, application_name: app, connectionTimeoutMillis: 15000, query_timeout: 60000 });

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 60000).toFixed(1).padStart(5)}m]`, ...a);
const R = { run: { tag: TAG, sessionId: SID, base: BASE, ref: REF, startedAt: new Date().toISOString(), safe: SAFE }, sections: {}, connSeries: [] };
const pct = (a, p) => (a.length ? Math.round([...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]) : null);
const stats = (a) => ({ n: a.length, p50: pct(a, 0.5), p95: pct(a, 0.95), p99: pct(a, 0.99), max: a.length ? Math.round(Math.max(...a)) : null });
const range = (n) => Array.from({ length: n }, (_, i) => i);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const save = () => writeFileSync(`${OUT}/report.json`, JSON.stringify(R, null, 1));

// ------------------------------------------------------------ monitoring ----

const mon = pgc('direct', 'lt-infra-monitor');
async function conns() {
  const rows = (await mon.query(`select coalesce(usename,'(background)') u, coalesce(application_name,'') a, count(*)::int n from pg_stat_activity group by 1,2`)).rows;
  const c = { total: 0, postgrest: 0, supavisor: 0, realtime: 0, auth: 0, storage: 0, test: 0, platform: 0 };
  for (const r of rows) {
    c.total += r.n;
    const k = r.a.startsWith('PostgREST') ? 'postgrest' : (r.a === 'Supavisor' || r.u === 'pgbouncer') ? 'supavisor'
      : /realtime/i.test(r.u + r.a) ? 'realtime' : r.u === 'supabase_auth_admin' ? 'auth' : r.u === 'supabase_storage_admin' ? 'storage'
        : r.a.startsWith('lt-infra') ? 'test' : 'platform';
    c[k] += r.n;
  }
  return c;
}
let section = 'start';
let sampler = null;
function startSampler() {
  sampler = setInterval(async () => { try { R.connSeries.push({ t: Math.round((Date.now() - t0) / 1000), section, ...(await conns()) }); } catch { /* monitor busy */ } }, 1000);
}
const peakOf = (sec, key = 'total') => Math.max(0, ...R.connSeries.filter((s) => s.section === sec).map((s) => s[key]));

// ------------------------------------------------------------------ http ----

const H = { apikey: ANON, Authorization: `Bearer ${ANON}`, 'Content-Type': 'application/json' };
async function rest(method, path, body, extra = {}, timeout = 20000) {
  const s = performance.now();
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { ...H, ...extra }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
    const text = await r.text();
    return { ok: r.ok, status: r.status, ms: performance.now() - s, text: r.ok ? '' : text.slice(0, 160) };
  } catch (e) { return { ok: false, status: 0, ms: performance.now() - s, text: String(e.cause?.code || e.message || e).slice(0, 160) }; }
}
const getSessionRow = () => rest('GET', `sessions?select=current_team_id,status&session_id=eq.${SID}`);
const sbClient = () => createClient(SUPABASE_URL, ANON, { auth: { persistSession: false, autoRefreshToken: false }, realtime: { params: { eventsPerSecond: 10 } } });

async function realtimeJoin(timeout = 10000) {
  const sb = sbClient(); const s = Date.now();
  const ch = sb.channel(`probe-${Math.random().toString(36).slice(2)}`).on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `session_id=eq.${SID}` }, () => {});
  const res = await new Promise((r) => { const to = setTimeout(() => r({ ok: false, why: 'timeout' }), timeout); ch.subscribe((st, err) => { if (st === 'SUBSCRIBED') { clearTimeout(to); r({ ok: true }); } else if (st !== 'CLOSED') { clearTimeout(to); r({ ok: false, why: `${st} ${err?.message || ''}` }); } }); });
  const ms = Date.now() - s;
  await sb.removeAllChannels().catch(() => {}); sb.realtime.disconnect();
  return { ...res, ms };
}

// ------------------------------------------------------------ test data ----

const CRITERIA = [['وضوح المشكلة وأهميتها', 'المشكلة', 20], ['جودة الحل المقترح وفاعليته', 'الحل', 25], ['الأثر على استدامة المياه', 'الأثر', 25], ['قابلية التطبيق والتوسع', 'التطبيق', 15], ['جودة العرض والفريق', 'العرض', 15]];
const CHOICES = [['ممتاز', 5], ['جيد جدا', 4], ['جيد', 3], ['مقبول', 2], ['ضعيف', 1]];
const TEAMS = range(60).map((i) => `فريق ${String(i + 1).padStart(2, '0')}`);
let QUESTIONS = []; let JUDGES = [];

async function setupData() {
  const qs = CRITERIA.map(([text, sec, w]) => ({ text, section: sec, weight: w, choices: CHOICES.map(([t, cw]) => ({ text: t, weight: cw })) }));
  const { rows: [{ id: bank }] } = await mon.query('select create_question_bank($1, $2::jsonb) id', [`${TAG} بنك اختبار البنية`, JSON.stringify(qs)]);
  const { rows } = await mon.query(`select q.id, q.text, json_agg(json_build_object('id', c.id, 'text', c.text) order by c.position) choices
                                      from questions q join question_choices c on c.question_id = q.id where q.bank_id = $1 group by q.id, q.text`, [bank]);
  QUESTIONS = CRITERIA.map(([t]) => rows.find((r) => r.text === t));
  await mon.query(`insert into sessions (name, session_id, host_token, status, current_team_index, current_team_id, total_points)
                   values ($1, $2, gen_random_uuid()::text, 'active', 0, $3, 100)`, [`${TAG} load test session — اختبار البنية`, SID, TEAMS[0]]);
  await mon.query(`insert into session_teams (session_id, name, position, track) select $1, t, i - 1, 'مسار ' || ((i - 1) / 15 + 1) from unnest($2::text[]) with ordinality u(t, i)`, [SID, TEAMS]);
  await mon.query('insert into session_questions (session_id, question_id, position) select $1, q, i - 1 from unnest($2::uuid[]) with ordinality u(q, i)', [SID, QUESTIONS.map((q) => q.id)]);
  JUDGES = (await mon.query(`insert into judges (name, judge_token, session_id, last_seen_at) select 'محكم اختبار ' || g, gen_random_uuid()::text, $1, now() from generate_series(1, 300) g returning id`, [SID])).rows.map((r) => r.id);
}
const randomAnswer = (judges = JUDGES) => { const q = pick(QUESTIONS); const c = pick(q.choices); return { session_id: SID, team_id: pick(TEAMS), judge_id: pick(judges), question_id: q.id, choice_id: c.id, answer: c.text, updated_at: new Date().toISOString() }; };
const upsertAnswer = (a, timeout) => rest('POST', 'answers?on_conflict=session_id,team_id,judge_id,question_id', a, { Prefer: 'resolution=merge-duplicates,return=minimal' }, timeout);

const FINGERPRINT_SQL = `
  select 'sessions' t, count(*)::int n, md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) h from sessions x where session_id <> $1
  union all select 'session_teams', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.session_id, x.name), '')) from session_teams x where session_id <> $1
  union all select 'session_questions', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.session_id, x.question_id), '')) from session_questions x where session_id <> $1
  union all select 'judges', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from judges x where session_id is distinct from $1
  union all select 'answers', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from answers x where session_id is distinct from $1
  union all select 'session_results', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from session_results x where session_id <> $1
  union all select 'question_banks', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from question_banks x where name not like $2
  union all select 'questions', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from questions x where bank_id not in (select id from question_banks where name like $2) or bank_id is null
  union all select 'teams', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from teams x`;
const fingerprint = async () => Object.fromEntries((await mon.query(FINGERPRINT_SQL, [SID, `${TAG}%`])).rows.map((r) => [r.t, `${r.n}:${r.h.slice(0, 10)}`]));

async function cleanup() {
  const out = {};
  for (const [k, sql, p] of [
    ['answers', 'delete from answers where session_id=$1', [SID]], ['session_results', 'delete from session_results where session_id=$1', [SID]],
    ['judges', 'delete from judges where session_id=$1', [SID]], ['sessions', 'delete from sessions where session_id=$1', [SID]],
    ['questions', 'delete from questions where bank_id in (select id from question_banks where name like $1)', [`${TAG}%`]],
    ['question_banks', 'delete from question_banks where name like $1', [`${TAG}%`]],
  ]) out[k] = (await mon.query(sql, p)).rowCount;
  return out;
}

// ================================================================ A1 ====

async function A1() {
  section = 'A1'; log('A1 connection paths and latency');
  const out = {};
  for (const kind of ['direct', 'session', 'transaction']) {
    const connectMs = []; let rtt = []; let err = null;
    try {
      for (let i = 0; i < 5; i++) { const c = pgc(kind, 'lt-infra-latency'); const s = performance.now(); await c.connect(); connectMs.push(performance.now() - s); if (i < 4) await c.end(); else { for (let k = 0; k < 30; k++) { const s2 = performance.now(); await c.query('select 1'); rtt.push(performance.now() - s2); } await c.end(); } }
    } catch (e) { err = e.message; }
    out[kind] = { connectMs: stats(connectMs), queryRttMs: stats(rtt), error: err };
    log(`  ${kind.padEnd(11)} connect p50 ${out[kind].connectMs.p50} ms, query p50 ${out[kind].queryRttMs.p50} ms ${err || ''}`);
  }
  const r = []; for (let i = 0; i < 30; i++) r.push((await getSessionRow()).ms);
  out.restGet = stats(r);
  const a = []; for (let i = 0; i < 10; i++) { const s = performance.now(); await fetch(`${SUPABASE_URL}/auth/v1/health`, { headers: { apikey: ANON } }); a.push(performance.now() - s); }
  out.authHealth = stats(a);
  const rj = []; for (let i = 0; i < 5; i++) rj.push((await realtimeJoin()).ms);
  out.realtimeConnectAndJoin = stats(rj);
  const w = []; for (let i = 0; i < 10; i++) { const s = performance.now(); await (await fetch(`${BASE}/judge/${SID}`)).text(); w.push(performance.now() - s); }
  out.websiteHtml = stats(w);
  log(`  REST p50 ${out.restGet.p50} ms, auth ${out.authHealth.p50} ms, realtime join ${out.realtimeConnectAndJoin.p50} ms, site ${out.websiteHtml.p50} ms`);
  R.sections.A1 = out;
}

// ================================================================ A2 ====

async function A2() {
  section = 'A2'; log('A2 database limits');
  const { rows: [s] } = await mon.query(`select version() v, current_setting('max_connections')::int max_connections, current_setting('superuser_reserved_connections')::int superuser_reserved,
      current_setting('shared_buffers') shared_buffers, current_setting('work_mem') work_mem, current_setting('max_wal_senders') wal_senders,
      current_setting('max_replication_slots') slots, pg_size_pretty(pg_database_size(current_database())) db_size,
      (select string_agg(rolname || ': ' || array_to_string(rolconfig, ' '), ' | ') from pg_roles where rolname in ('anon','authenticated','authenticator')) role_timeouts`);
  const idle = await conns();
  const byApp = (await mon.query(`select coalesce(usename,'(background)') usename, coalesce(application_name,'') app, count(*)::int n from pg_stat_activity group by 1,2 order by 3 desc`)).rows;
  R.sections.A2 = { ...s, idleConnections: idle, byApp, freeForClients: s.max_connections - s.superuser_reserved - idle.total };
  log(`  max_connections ${s.max_connections} (${s.superuser_reserved} reserved), in use at idle ${idle.total} -> ${R.sections.A2.freeForClients} free; shared_buffers ${s.shared_buffers}`);
}

// ================================================================ A3 ====

async function A3() {
  section = 'A3'; log('A3 pooling');
  const out = {};
  // transaction pooler: 80 clients each run pg_sleep(1) at once
  const N = 80; const cs = [];
  const res = await Promise.allSettled(range(N).map(async () => { const c = pgc('transaction', 'lt-infra-tx'); await c.connect(); cs.push(c); }));
  const connected = res.filter((r) => r.status === 'fulfilled').length;
  section = 'A3-tx';
  const s = Date.now();
  const q = await Promise.allSettled(cs.map((c) => c.query('select pg_sleep(1)')));
  const total = Date.now() - s;
  const peakServer = peakOf('A3-tx', 'supavisor');
  out.transactionPooler = { clients: connected, queriesOk: q.filter((r) => r.status === 'fulfilled').length, allDoneMs: total, effectivePoolSize: Math.round((connected * 1000) / total), peakServerConnectionsSeen: peakServer,
    note: `${connected} clients each ran a 1 s query; with a pool of P server connections this takes about ${connected}/P seconds` };
  await Promise.allSettled(cs.map((c) => c.end()));
  log(`  transaction pooler: ${connected} clients, all 1 s queries done in ${total} ms -> about ${out.transactionPooler.effectivePoolSize} server connections`);
  // session pooler: each client keeps its own server connection
  section = 'A3-session';
  const held = []; let err = null; const connectMs = [];
  for (let i = 0; i < 40 && !err; i++) {
    const c = pgc('session', 'lt-infra-session'); c.on('error', () => {});
    const st = performance.now();
    try { await Promise.race([c.connect().then(() => c.query('select 1')), sleep(12000).then(() => { throw new Error('no free connection within 12 s (client waits in queue)'); })]); held.push(c); connectMs.push(performance.now() - st); } catch (e) { err = e.message; c.end().catch(() => {}); }
  }
  await sleep(1500);
  out.sessionPooler = { heldOpen: held.length, refusedWith: err, connectMs: stats(connectMs), peakServerConnectionsSeen: peakOf('A3-session', 'supavisor') };
  log(`  session pooler: ${held.length} clients held a connection; next one: ${err || 'none refused up to 40'}`);
  await Promise.allSettled(held.map((c) => c.end()));
  R.sections.A3 = out;
}

// ================================================================ A4 ====

async function probeSite() {
  const seq = []; for (let i = 0; i < 8; i++) seq.push(await getSessionRow());
  const conc = await Promise.all(range(20).map(() => getSessionRow()));
  const write = await upsertAnswer(randomAnswer());
  const rt = await realtimeJoin(10000);
  const sum = (a) => ({ ok: a.filter((r) => r.ok).length, of: a.length, p50: pct(a.map((r) => r.ms), 0.5), max: Math.round(Math.max(...a.map((r) => r.ms))), errors: [...new Set(a.filter((r) => !r.ok).map((r) => `${r.status} ${r.text}`))].slice(0, 3) });
  return { restSequential: sum(seq), rest20AtOnce: sum(conc), answerWrite: { ok: write.ok, status: write.status, ms: Math.round(write.ms), error: write.text }, realtimeJoin: rt };
}

async function A4() {
  if (SAFE) { R.sections.A4 = { skipped: 'safe mode' }; return; }
  section = 'A4'; log('A4 max connections');
  const out = {};
  const before = await conns();
  // Postgres itself, through the direct address
  section = 'A4-direct';
  const held = []; let refused = null; const start = Date.now();
  while (!refused && held.length < 100) {
    const batch = await Promise.allSettled(range(4).map(async () => { const c = pgc('direct', 'lt-infra-saturate'); c.on('error', () => {}); await c.connect(); await c.query('select 1'); return c; }));
    for (const b of batch) { if (b.status === 'fulfilled') held.push(b.value); else refused ||= b.reason.message; }
  }
  const atMax = await conns();
  log(`  Postgres full after ${held.length} extra connections (${atMax.total} total): ${refused}`);
  const pooled = await (async () => { const c = pgc('transaction', 'lt-infra-pooled-while-full'); c.on('error', () => {}); try { await c.connect(); await c.query('select 1'); await c.end(); return 'ok'; } catch (e) { return e.message; } })();
  const whileFull = await probeSite();
  log(`  while full: REST ${whileFull.restSequential.ok}/${whileFull.restSequential.of} + ${whileFull.rest20AtOnce.ok}/20 at once (max ${whileFull.rest20AtOnce.max} ms), answer write ${whileFull.answerWrite.status}, realtime join ${whileFull.realtimeJoin.ok}, pooler ${pooled}`);
  await Promise.allSettled(held.map((c) => c.end()));
  const heldMs = Date.now() - start;
  await sleep(5000);
  const recovered = await probeSite();
  out.postgres = { connectionsBefore: before.total, extraConnectionsOpened: held.length, totalAtLimit: atMax.total, refusedWith: refused, heldForMs: heldMs, siteWhileFull: whileFull, newPooledConnectionWhileFull: pooled, siteAfterRelease: recovered };
  log(`  after release: REST ${recovered.rest20AtOnce.ok}/20 at once, realtime join ${recovered.realtimeJoin.ok}`);
  // Supavisor client limit (transaction pooler)
  section = 'A4-pooler';
  const pc = []; let prefused = null;
  while (!prefused && pc.length < 500) {
    const batch = await Promise.allSettled(range(25).map(async () => { const c = pgc('transaction', 'lt-infra-poolclients'); c.on('error', () => {}); await c.connect(); return c; }));
    for (const b of batch) { if (b.status === 'fulfilled') pc.push(b.value); else prefused ||= b.reason.message; }
  }
  const poolQuery = await Promise.allSettled(pc.slice(0, 50).map((c) => c.query('select 1')));
  const siteWhilePoolerFull = await probeSite();
  log(`  pooler refused after ${pc.length} clients: ${prefused}; site meanwhile REST ${siteWhilePoolerFull.rest20AtOnce.ok}/20`);
  await Promise.allSettled(pc.map((c) => c.end()));
  out.pooler = { clientsAccepted: pc.length, refusedWith: prefused, queriesOnHeldClients: `${poolQuery.filter((r) => r.status === 'fulfilled').length}/${poolQuery.length}`, siteWhilePoolerFull, peakDbConnections: peakOf('A4-pooler') };
  R.sections.A4 = out;
}

// ================================================================ A5 ====

async function level(conc, seconds, mix) {
  section = `A5-${conc}`;
  const stop = Date.now() + seconds * 1000; const lat = { upsert: [], poll: [], leaderboard: [] }; const st = {}; let n = 0; let errs = 0; const sample = new Set();
  await Promise.all(range(conc).map(async () => {
    while (Date.now() < stop) {
      const r = Math.random(); let res; let kind;
      if (r < mix.upsert) { kind = 'upsert'; res = await upsertAnswer(randomAnswer()); }
      else if (r < mix.upsert + mix.poll) { kind = 'poll'; res = await getSessionRow(); }
      else { kind = 'leaderboard'; res = await rest('POST', 'rpc/session_leaderboard', { p_session_id: SID }); }
      n++; lat[kind].push(res.ms); st[res.status] = (st[res.status] || 0) + 1;
      if (!res.ok) { errs++; if (sample.size < 4) sample.add(`${kind} ${res.status} ${res.text}`); }
    }
  }));
  const out = { concurrent: conc, seconds, requests: n, perSecond: Math.round(n / seconds), errors: errs, errorPct: +((100 * errs) / Math.max(1, n)).toFixed(2), statuses: st,
    answerWriteMs: stats(lat.upsert), pollMs: stats(lat.poll), leaderboardMs: stats(lat.leaderboard), sampleErrors: [...sample], peakPostgrestConnections: peakOf(section, 'postgrest'), peakDbConnections: peakOf(section) };
  log(`  ${String(conc).padStart(3)} at once: ${out.perSecond} req/s, writes p50 ${out.answerWriteMs.p50} / p95 ${out.answerWriteMs.p95} ms, poll p95 ${out.pollMs.p95}, leaderboard p95 ${out.leaderboardMs.p95}, errors ${out.errorPct}% , PostgREST conns ${out.peakPostgrestConnections}${sample.size ? ' :: ' + [...sample][0] : ''}`);
  return out;
}

async function A5() {
  section = 'A5'; log('A5 API stress ramp');
  const out = { levels: [] };
  const mix = { upsert: 0.75, poll: 0.2, leaderboard: 0.05 };
  for (const conc of [10, 25, 50, 100, 200, 300]) {
    const r = await level(conc, 20, mix);
    out.levels.push(r);
    save();
    if (r.errorPct > 20 || (r.answerWriteMs.p95 ?? 0) > 15000) { log('  stopping the ramp: too many errors or too slow'); break; }
    await sleep(4000);
  }
  // read storm: 300 devices polling at the same instant
  section = 'A5-storm';
  const waves = [];
  for (let w = 0; w < 3; w++) { const rs = await Promise.all(range(300).map(() => getSessionRow())); waves.push({ ok: rs.filter((r) => r.ok).length, p50: pct(rs.map((r) => r.ms), 0.5), p95: pct(rs.map((r) => r.ms), 0.95), max: Math.round(Math.max(...rs.map((r) => r.ms))) }); await sleep(2000); }
  out.readStorm300 = waves;
  log(`  read storm 300 at once: ${waves.map((w) => `${w.ok}/300 p95 ${w.p95} ms`).join(', ')}`);
  // leaderboard / progress speed on the now-large answer table
  section = 'A5-size';
  const { rows: [{ n }] } = await mon.query('select count(*)::int n from answers where session_id=$1', [SID]);
  const lb = []; const pr = [];
  for (let i = 0; i < 10; i++) { lb.push((await rest('POST', 'rpc/session_leaderboard', { p_session_id: SID })).ms); pr.push((await rest('POST', 'rpc/session_team_progress', { p_session_id: SID, p_team: pick(TEAMS) })).ms); }
  out.largeTable = { answersInTestSession: n, realEventAnswers: 30 * 60 * 5, leaderboardMs: stats(lb), teamProgressMs: stats(pr) };
  log(`  with ${n} answers in one session (a real event has ${30 * 60 * 5}): leaderboard p50 ${out.largeTable.leaderboardMs.p50} ms, team progress p50 ${out.largeTable.teamProgressMs.p50} ms`);
  R.sections.A5 = out;
}

// ================================================================ A6 ====

async function A6() {
  if (SAFE) { R.sections.A6 = { skipped: 'safe mode' }; return; }
  section = 'A6'; log('A6 realtime ramp');
  const out = { levels: [] };
  const clients = []; const dbSentAt = new Map();
  const sender = sbClient();
  const sch = sender.channel(`session-${SID}`);
  await new Promise((r) => sch.subscribe((st) => st === 'SUBSCRIBED' && r()));
  const addClient = () => {
    const sb = sbClient(); const rec = { sb, got: new Map(), errors: [] }; const s = Date.now();
    const ch1 = sb.channel(`session-${SID}`).on('broadcast', { event: 'team-change' }, (m) => rec.got.set(m.payload.k, Date.now() - m.payload.sentAt))
      .on('system', {}, (p) => { if (p && p.status && p.status !== 'ok') rec.errors.push(`system: ${JSON.stringify(p).slice(0, 140)}`); });
    const ch2 = sb.channel(`session-row-${SID}`).on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `session_id=eq.${SID}` },
      (p) => { const k = `db:${p.new.current_team_id}`; if (dbSentAt.has(k)) rec.got.set(k, Date.now() - dbSentAt.get(k)); });
    rec.joinP = Promise.all([ch1, ch2].map((ch) => new Promise((res) => {
      const to = setTimeout(() => { rec.errors.push('join timeout 20 s'); res(false); }, 20000);
      ch.subscribe((st, err) => { if (st === 'SUBSCRIBED') { clearTimeout(to); res(true); } else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') { clearTimeout(to); rec.errors.push(`${st} ${err?.message || ''}`.trim()); res(false); } });
    }))).then((ok) => { rec.joinMs = Date.now() - s; rec.ok = ok.every(Boolean); });
    clients.push(rec);
  };
  let k = 0;
  for (const target of [30, 60, 100, 150]) {
    section = `A6-${target}`;
    while (clients.length < target) { addClient(); if (clients.length % 10 === 0) await sleep(1000); }
    await Promise.all(clients.map((c) => c.joinP));
    await sleep(2000);
    const keys = [];
    for (let i = 0; i < 3; i++) { const key = `b${target}-${i}`; keys.push(key); await sch.send({ type: 'broadcast', event: 'team-change', payload: { k: key, sentAt: Date.now() } }); await sleep(3000); }
    const dkeys = [];
    for (let i = 0; i < 2; i++) { const team = `${TEAMS[k++ % 60]}`; const key = `db:${team}-${target}-${i}`; dbSentAt.set(key, Date.now()); dkeys.push(key); await mon.query('update sessions set current_team_id=$1, updated_at=now() where session_id=$2', [`${team}-${target}-${i}`, SID]); await sleep(4000); }
    const joined = clients.filter((c) => c.ok).length;
    const bLat = keys.flatMap((key) => clients.map((c) => c.got.get(key)).filter((v) => v !== undefined));
    const dLat = dkeys.flatMap((key) => clients.map((c) => c.got.get(key)).filter((v) => v !== undefined));
    const errors = [...new Set(clients.flatMap((c) => c.errors))].slice(0, 5);
    const r = { sockets: target, joined, joinMs: stats(clients.slice(-Math.min(30, target)).map((c) => c.joinMs)),
      broadcastDelivered: `${bLat.length}/${keys.length * target}`, broadcastMs: stats(bLat), dbEventDelivered: `${dLat.length}/${dkeys.length * target}`, dbEventMs: stats(dLat),
      errors, realtimeDbConnections: peakOf(section, 'realtime'), totalDbConnections: peakOf(section) };
    out.levels.push(r); save();
    log(`  ${target} sockets: joined ${joined}, team-change broadcast ${r.broadcastDelivered} (p95 ${r.broadcastMs.p95} ms), db event ${r.dbEventDelivered} (p95 ${r.dbEventMs.p95} ms)${errors.length ? ' errors: ' + errors.join(' | ') : ''}`);
    if (joined < target * 0.8) { log('  stopping the ramp: joins failing'); break; }
  }
  for (const c of clients) { c.sb.removeAllChannels().catch(() => {}); c.sb.realtime.disconnect(); }
  sender.removeAllChannels().catch(() => {}); sender.realtime.disconnect();
  await mon.query('update sessions set current_team_id=$1 where session_id=$2', [TEAMS[0], SID]);
  R.sections.A6 = out;
}

// ================================================================ A7 ====

async function A7() {
  section = 'A7'; log('A7 answer spikes');
  const out = [];
  const host = sbClient(); let events = 0;
  const ch = host.channel(`answers-${SID}`).on('postgres_changes', { event: '*', schema: 'public', table: 'answers', filter: `session_id=eq.${SID}` }, () => { events++; });
  await new Promise((r) => ch.subscribe((st) => st === 'SUBSCRIBED' && r()));
  await sleep(1500);
  let teamCursor = 0;
  for (const [judges, reps] of [[30, 3], [90, 2], [200, 1]]) {
    for (let rep = 0; rep < reps; rep++) {
      section = `A7-${judges}`;
      const team = `دفعة ${judges}-${rep}-${teamCursor++}`;   // a fresh team id: every write is an insert
      const js = JUDGES.slice(0, judges);
      const batch = js.flatMap((j) => QUESTIONS.map((q) => { const c = pick(q.choices); return { session_id: SID, team_id: team, judge_id: j, question_id: q.id, choice_id: c.id, answer: c.text, updated_at: new Date().toISOString() }; }));
      const e0 = events; const s = Date.now();
      const rs = await Promise.all(batch.map((a) => upsertAnswer(a, 30000)));
      const allMs = Date.now() - s;
      const ok = rs.filter((r) => r.ok).length;
      const deliveredIn = await (async () => { const s2 = Date.now(); while (Date.now() - s2 < 20000) { if (events - e0 >= ok) return Date.now() - s; await sleep(100); } return null; })();
      const { rows: [{ n }] } = await mon.query('select count(*)::int n from answers where session_id=$1 and team_id=$2', [SID, team]);
      const r = { judges, writes: batch.length, ok, stored: n, allWrittenMs: allMs, writeMs: stats(rs.map((x) => x.ms)), hostLiveEvents: events - e0, hostGotAllWithinMs: deliveredIn,
        errors: [...new Set(rs.filter((x) => !x.ok).map((x) => `${x.status} ${x.text}`))].slice(0, 3), peakDbConnections: peakOf(section) };
      out.push(r); save();
      log(`  ${judges} judges x 5 at once: ${ok}/${batch.length} ok, stored ${n}, all written in ${allMs} ms (p95 ${r.writeMs.p95}), host live events ${r.hostLiveEvents}/${ok}${deliveredIn ? ` in ${deliveredIn} ms` : ' (not all within 20 s)'}`);
      await sleep(4000);
    }
  }
  host.removeAllChannels().catch(() => {}); host.realtime.disconnect();
  R.sections.A7 = out;
}

// ================================================================ A8 ====

async function A8() {
  section = 'A8'; log('A8 website load');
  const html = await (await fetch(`${BASE}/judge/${SID}`)).text();
  const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css|png|svg|webp|jpg|ico|woff2?))"/g)].map((m) => m[1]))];
  const out = { assets: assets.length, rounds: [] };
  let bytes = 0;
  for (let round = 0; round < 3; round++) {
    const times = await Promise.all(range(30).map(async () => {
      const s = performance.now(); let b = 0;
      const h = await fetch(`${BASE}/judge/${SID}`, { headers: { 'Cache-Control': 'no-cache' } }); b += (await h.arrayBuffer()).byteLength;
      await Promise.all(assets.map(async (a) => { const r = await fetch(BASE + a, { headers: { 'Cache-Control': 'no-cache' } }); b += (await r.arrayBuffer()).byteLength; }));
      bytes = b; return performance.now() - s;
    }));
    out.rounds.push(stats(times));
    await sleep(1000);
  }
  out.bytesPerDevice = bytes;
  log(`  30 devices load the judge page at once (${assets.length} files, ${(bytes / 1024).toFixed(0)} KB each): ${out.rounds.map((r) => `p50 ${r.p50} / max ${r.max} ms`).join(', ')}`);
  R.sections.A8 = out;
}

// ================================================================ main ====

async function main() {
  await mon.connect();
  mon.on('error', (e) => log('monitor connection error', e.message));
  const { rows: [live] } = await mon.query(`select (select count(*) from judges where last_seen_at > now() - interval '15 minutes' and session_id not like 'lt%')::int judges_recent,
                                                    (select count(*) from sessions where status = 'active' and updated_at > now() - interval '30 minutes' and session_id not like 'lt%')::int sessions_recent`);
  R.run.liveActivity = live;
  if (live.judges_recent || live.sessions_recent) { SAFE = true; R.run.safe = true; log(`Real activity on the site (${JSON.stringify(live)}): limit tests skipped`); }
  R.run.fingerprintBefore = await fingerprint();
  log(`INFRA TEST ${TAG} session ${SID} | ${REF} (PRODUCTION) | ${BASE}${SAFE ? ' | SAFE MODE' : ''}`);
  startSampler();
  await setupData();
  log(`  test session ready: 60 teams, 5 criteria, ${JUDGES.length} judge records`);
  for (const [name, fn] of [['A1', A1], ['A2', A2], ['A3', A3], ['A4', A4], ['A5', A5], ['A6', A6], ['A7', A7], ['A8', A8]]) {
    if (!want(name)) continue;
    try { await fn(); } catch (e) { R.sections[name] = { ...(R.sections[name] || {}), error: String(e.stack || e).slice(0, 400) }; log(`${name} FAILED: ${e.message}`); }
    save();
  }
}

main()
  .catch((e) => { R.fatal = String(e.stack || e); log('FATAL', e.message); })
  .finally(async () => {
    clearInterval(sampler);
    try {
      R.run.cleanup = await cleanup();
      R.run.fingerprintAfter = await fingerprint();
      R.run.realDataUnchanged = JSON.stringify(R.run.fingerprintAfter) === JSON.stringify(R.run.fingerprintBefore);
      log(`cleanup ${JSON.stringify(R.run.cleanup)}; real data unchanged: ${R.run.realDataUnchanged}`);
    } catch (e) { log('CLEANUP FAILED', e.message, `-> node stress/cleanup.mjs ${TAG}`); }
    R.run.minutes = +((Date.now() - t0) / 60000).toFixed(1);
    save();
    await mon.end().catch(() => {});
    log(`report ${OUT}/report.json`);
    process.exit(0);
  });

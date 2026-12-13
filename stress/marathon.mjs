/**
 * 12-hour live marathon for مياهثون: 30 judges x 60 teams on the LIVE site,
 * paced like the real day, with breaks, network trouble and iPads that sleep or die.
 *
 *   Host            the REAL control page in Chromium (a laptop), signed in as the
 *                   admin with a one-time link (no password typed). Clicks «بدء
 *                   التحكيم», «التالي» (accepting the "not finished" warning) and «إنهاء».
 *   6 iPads         REAL judge pages in WebKit (the iPad Safari engine), iPad Pro 11.
 *   2 iPads         REAL judge pages in Chromium, used for sleep: the page is frozen
 *                   (timers and sockets stop, like a locked iPad) and later woken.
 *   22 judges       protocol-level judges making the calls the judge page makes.
 *
 * Day plan (12 h): judges arrive, 60 teams of ~9.5 min, breaks after teams 12
 * (coffee 15 min), 24 (lunch + Dhuhr 70 min), 36 (Asr 20 min), 48 (Maghrib 25 min).
 * Judges answer at their own pace inside each round, sometimes change answers.
 *
 * Faults (team numbers for 60 teams; scaled for shorter runs):
 *   3  reload mid-answer            5  internet lost 45 s          7  screen locked 3 min
 *   9  offline across a team change 10 host reloads                12 break: iPad frozen all break
 *   15 venue Wi-Fi down 3 min (every device)   18 rapid answer changes
 *   20-22 slow Wi-Fi (0.6-1.8 s per request), judges correct answers quickly
 *   24 lunch: iPad battery dies (back 15 min late), iPad asleep 65 min, host laptop asleep 65 min
 *   30 iPad breaks, judge continues on a spare iPad with the same name
 *   33 internet lost 25 min         36 three short screen locks    40 host offline at «التالي»
 *   42 realtime blocked 2 min across a team change (HTTP works)  45 + 60 everyone answers at once
 *   48 iPad dies with unsent answers, charged and reopened in the break
 *   52 host laptop sleeps 5 min, then reloads   55 reload with no internet
 *   60 a judge is offline when the host ends; answers arrive after «إنهاء»
 *   simulated judges: sockets cut, reloads, short outages, laptops closed in breaks,
 *   one asleep 40 min, one asleep 90 min across lunch.
 *
 * Telemetry every minute: database connections, API latency, each page's
 * connection chip, pending answers, memory (Chromium pages), Node memory.
 * At the end every stored answer is compared with what each judge last chose,
 * scores and saved results are recomputed independently, and all test rows
 * are removed (tag LT<runid>; stress/cleanup.mjs also finds them).
 *
 *   PW_DIR=<playwright 1.61 folder> node stress/marathon.mjs                (12 h)
 *   PW_DIR=... node stress/marathon.mjs --hours 0.75 --teams 20             (smoke)
 *   options: --keep --headed --sim-judges 22
 */

import { createRequire } from 'node:module';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';

const req = createRequire(process.env.PW_DIR ? `${process.env.PW_DIR}/package.json` : import.meta.url);
const { chromium, webkit, devices } = req('playwright');
try { process.loadEnvFile('.env.local'); } catch { /* exported env */ }

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY || !process.env.DATABASE_URL) { console.error('Missing Supabase env'); process.exit(1); }
const BASE = (process.env.BASE_URL || 'https://miahjudgesystem.vercel.app').replace(/\/$/, '');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const REF = new URL(SUPABASE_URL).hostname.split('.')[0];

// ---------------------------------------------------------------- config ----

function arg(name, dflt) { const i = process.argv.indexOf(`--${name}`); if (i === -1) return dflt; const v = process.argv[i + 1]; return v && !v.startsWith('--') ? v : true; }
const CFG = {
  hours: Number(arg('hours', 12)), teams: Number(arg('teams', 60)), tracks: Number(arg('tracks', 4)),
  webkitJudges: 6, sleepJudges: 2, simJudges: Number(arg('sim-judges', 22)),
  keep: Boolean(arg('keep', false)), headed: Boolean(arg('headed', false)),
};
CFG.judges = CFG.webkitJudges + CFG.sleepJudges + CFG.simJudges;
const T = CFG.teams;
const SCALE = CFG.hours / 12;
/** event minutes -> ms of this run (12 h run: 1:1) */
const dur = (min, floorS = 20) => Math.round(Math.max(floorS * 1000, min * 60000 * SCALE));
const rAt = (f) => Math.min(T, Math.max(1, Math.round(f * T)));
const BREAKS = [
  { f: 0.2, min: 15, name: 'استراحة القهوة' }, { f: 0.4, min: 70, name: 'الغداء وصلاة الظهر' },
  { f: 0.6, min: 20, name: 'صلاة العصر' }, { f: 0.8, min: 25, name: 'صلاة المغرب' },
].map((b, i) => ({ ...b, n: i + 1, after: rAt(b.f), ms: dur(b.min, 60) }));
const LEAD_MS = dur(10, 90); const CLOSE_MS = dur(10, 60);
const ROUND_MS = Math.round((CFG.hours * 3600000 - LEAD_MS - CLOSE_MS - BREAKS.reduce((s, b) => s + b.ms, 0)) / T);
const PACE = Math.min(1, ROUND_MS / 570000);
const START_AT = [];
{ let t = LEAD_MS; for (let r = 1; r <= T; r++) { START_AT[r] = t; t += ROUND_MS; const b = BREAKS.find((x) => x.after === r); if (b && r < T) t += b.ms; } }
const breakAfter = (r) => (r < T ? BREAKS.find((b) => b.after === r) : null);
const F = {
  reload: rAt(0.05), shortOffline: rAt(0.08), lock: rAt(0.12), across: rAt(0.15), hostReload: rAt(0.17),
  venueOutage: rAt(0.25), storm: rAt(0.3), slowFrom: rAt(0.33), slowTo: rAt(0.38), simSleep: rAt(0.33),
  spare: rAt(0.5), longOffline: rAt(0.55), repeatLocks: rAt(0.6), hostOffline: rAt(0.67), rtOutage: rAt(0.7),
  burst1: rAt(0.75), dieUnsent: rAt(0.8), hostReloadSleep: rAt(0.87), offlineReload: rAt(0.92), burst2: T,
};
if (F.rtOutage >= T) F.rtOutage = T - 1;

const RUN_ID = new Date().toISOString().replace(/[-:T.]/g, '').slice(2, 12);
const TAG = `LT${RUN_ID}`;
const SID = `lt${RUN_ID.slice(-6)}`;
const OUT = `stress/results/marathon-${RUN_ID}`;
mkdirSync(OUT, { recursive: true });

const CRITERIA = [
  { text: 'وضوح المشكلة وأهميتها', section: 'المشكلة', weight: 20 },
  { text: 'جودة الحل المقترح وفاعليته', section: 'الحل', weight: 25 },
  { text: 'الأثر على استدامة المياه', section: 'الأثر', weight: 25 },
  { text: 'قابلية التطبيق والتوسع', section: 'التطبيق', weight: 15 },
  { text: 'جودة العرض والفريق', section: 'العرض', weight: 15 },
];
const CHOICES = [{ text: 'ممتاز', weight: 5 }, { text: 'جيد جدا', weight: 4 }, { text: 'جيد', weight: 3 }, { text: 'مقبول', weight: 2 }, { text: 'ضعيف', weight: 1 }];
const TRACKS = ['إدارة الطلب على المياه', 'جودة المياه ومعالجتها', 'المياه والطاقة', 'الزراعة الذكية', 'مسار 5', 'مسار 6'].slice(0, CFG.tracks);
const TEAMS = Array.from({ length: T }, (_, i) => `فريق ${String(i + 1).padStart(2, '0')}`);
const PER_TRACK = Math.ceil(T / CFG.tracks);
const trackOf = (i) => TRACKS[Math.floor(i / PER_TRACK)];
const QUALITY = TEAMS.map(() => Math.floor(Math.random() * 4));
const pickIndex = (ti, not = -1) => { for (;;) { const v = Math.max(0, Math.min(4, QUALITY[ti] + Math.floor(Math.random() * 3) - 1)); if (v !== not) return v; if (Math.random() < 0.3) return (not + 1) % 5; } };
const gapMs = () => Math.max(600, (2000 + Math.random() * 18000) * PACE);
let QIDS = [];
// The judges that join through the real UI need their names in the live roster
// dropdown (option value = name). Seeded before the run, removed after. The
// simulated judges insert into `judges` directly and never touch the roster.
const BROWSER_JUDGE_NAMES = [
  ...Array.from({ length: CFG.webkitJudges }, (_, i) => `محكم آيباد ${i + 1}`),
  ...Array.from({ length: CFG.sleepJudges }, (_, i) => `محكم آيباد كروم ${i + 1}`),
];
let ROSTER_ADDED = [];

// --------------------------------------------------------------- metrics ----

const t0 = Date.now();
const clock = () => { const s = Math.floor((Date.now() - t0) / 1000); return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const log = (...a) => console.log(`[${clock()}]`, ...a);
const M = {
  run: { tag: TAG, sessionId: SID, base: BASE, supabaseRef: REF, startedAt: new Date().toISOString(), config: CFG, roundMinutes: +(ROUND_MS / 60000).toFixed(2),
    breaks: BREAKS.map((b) => ({ name: b.name, afterTeam: b.after, minutes: +(b.ms / 60000).toFixed(1) })), faultRounds: F, plannedHours: CFG.hours },
  checks: [], scenarios: [], rounds: [], errors: [], telemetry: [],
  sim: { answerMs: [], written: 0, failed: 0, queuedOffline: 0, replayed: 0, firstPath: { broadcast: 0, dbEvent: 0, poll: 0 }, delivery: { broadcast: [], dbEvent: [], poll: [] },
    socketKills: 0, socketRecoveredMs: [], reloads: 0, reconnects: 0, requests: 0, shortOffline: 0, breakSleepers: 0 },
  browser: { pageLoadMs: [], joinMs: [], deliveryMs: [], deliverySamples: [], answerPostMs: [], requests: 0, failedRequests: [], consoleErrors: [], pageErrors: [], dialogs: [],
    missingOnSubmit: [], quickChanges: 0, crashes: [] },
  host: { clickToHostMs: [], retries: [], rpc: { leaderboard: [], progress: [], teamAnswers: [] }, requests: 0, dialogs: [], consoleErrors: [], http401: [], tokenRefreshes: 0, failedRequests: [] },
  integrity: [],
};
const check = (id, title, ok, details) => {
  const status = ok === 'INFO' ? 'INFO' : ok ? 'PASS' : 'FAIL';
  M.checks.push({ id, title, status, details, at: clock() });
  log(`${status.padEnd(4)} ${id} ${title} :: ${typeof details === 'string' ? details : JSON.stringify(details)}`);
};
const recordError = (where, e) => { M.errors.push({ at: clock(), where, message: String(e?.message || e).slice(0, 300) }); if (M.errors.length > 5000) M.errors.splice(0, 1000); };
const pct = (arr, p) => (arr.length ? Math.round([...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * p))]) : null);
const stats = (a) => ({ n: a.length, p50: pct(a, 0.5), p95: pct(a, 0.95), p99: pct(a, 0.99), max: a.length ? Math.round(Math.max(...a)) : null });
const waitFor = async (fn, timeout = 30000, step = 100) => { const s = Date.now(); while (Date.now() - s < timeout) { if (await fn().catch(() => false)) return Date.now() - s; await sleep(step); } return null; };
const until = async (ms) => { while (Date.now() < t0 + ms && !ABORT) await sleep(Math.min(2000, t0 + ms - Date.now())); };
const save = () => { try { writeFileSync(`${OUT}/report.json`, JSON.stringify(M)); } catch (e) { console.error('save failed', e.message); } };
const progress = (s) => { try { writeFileSync(`${OUT}/progress.txt`, `${new Date().toISOString()} [${clock()}] ${s}\n`); } catch { /* ignore */ } };

// ----------------------------------------------------- database (robust) ----

let db = null;
async function dbConnect() {
  db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, keepAlive: true, application_name: 'lt-marathon' });
  db.on('error', (e) => { recordError('db', e); db = null; });
  await db.connect();
}
async function q(sql, p) {
  for (let a = 0; ; a++) {
    try { if (!db) await dbConnect(); return (await db.query(sql, p)).rows; }
    catch (e) { if (a >= 4 || /syntax|violates|does not exist|invalid input/.test(e.message)) throw e; recordError('db:retry', e); try { await db?.end(); } catch { /* gone */ } db = null; await sleep(3000 * (a + 1)); }
  }
}

// ---------------------------------------------- simulated judges' client ----

function makeClient(counter, owner) {
  return createClient(SUPABASE_URL, ANON_KEY, {
    realtime: { params: { eventsPerSecond: 10 } },
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => { counter?.(); if (owner?.netDown) throw new TypeError('fetch failed (simulated: no network)'); return fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30000) }); } },
  });
}

class Channels {
  constructor(owner, sb, specs, ping, onResync) { Object.assign(this, { owner, sb, specs, ping, onResync }); this.channels = new Map(); this.lastHeard = Date.now(); }
  start() { this.running = true; for (const s of this.specs) this.build(s); this.timer = setInterval(() => this.check(), 15000); }
  stop() { this.running = false; clearInterval(this.timer); for (const ch of this.channels.values()) this.destroy(ch); this.channels.clear(); }
  async destroy(ch) { try { await Promise.race([this.sb.removeChannel(ch), sleep(3000)]); } catch { /* gone */ } try { ch.teardown(); } catch { /* done */ } this.sb.realtime.channels = this.sb.realtime.channels.filter((c) => c !== ch); }
  build(spec) { const ch = spec.configure(this.sb.channel(spec.name)); ch.subscribe((st) => { if (st === 'SUBSCRIBED') this.lastHeard = Date.now(); }); this.channels.set(spec.name, ch); }
  joined(name) { const ch = this.channels.get(name); return Boolean(ch && ch.state === 'joined'); }
  allJoined() { return [...this.channels.values()].every((c) => c.state === 'joined') && this.sb.realtime.isConnected(); }
  async check() {
    if (!this.running || this.checking) return;
    this.checking = true;
    try {
      try { await this.ping(); this.lastHeard = Date.now(); } catch { return; }
      if ((this.owner.rtBlockedUntil || 0) > Date.now()) return;
      const broken = [...this.channels.entries()].filter(([, ch]) => ch.state === 'errored' || ch.state === 'closed');
      if (!this.sb.realtime.isConnected() || Date.now() - this.lastHeard > 60000) {
        M.sim.reconnects++;
        for (const ch of this.channels.values()) await this.destroy(ch);
        this.channels.clear(); this.sb.realtime.connect(); for (const s of this.specs) this.build(s); this.onResync?.();
      } else if (broken.length) {
        M.sim.reconnects++;
        for (const [name, ch] of broken) { await this.destroy(ch); this.channels.delete(name); this.build(this.specs.find((s) => s.name === name)); }
        this.onResync?.();
      }
    } finally { this.checking = false; }
  }
}

const ROUND_PLAN = new Map();     // team -> { r, clickAt, burstAt, slow }
const LEDGER = new Map();         // `${judgeId}|${team}|${qid}` -> { text, judge, slow, quick, at }
const ledgerSet = (judge, team, qi, text, extra = {}) => { const k = `${judge.id}|${team}|${QIDS[qi]}`; const prev = LEDGER.get(k); LEDGER.set(k, { text, judge: judge.label, slow: Boolean(extra.slow || prev?.slow), quick: Boolean(extra.quick || prev?.quick), outage: Boolean(extra.outage || prev?.outage), at: clock() }); };
let SLOW_ACTIVE = false; let VENUE_OUTAGE = false; let SESSION_ENDED = false; let ABORT = null;
function power() { try { const out = execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 3000 }); const m = out.match(/(\d+)%/); return { ac: out.includes('AC Power'), pct: m ? Number(m[1]) : null }; } catch { return null; } }

// ======================================================= SIMULATED JUDGE ====

class SimJudge {
  constructor(n) {
    this.n = n; this.label = `S${n}`; this.name = `محكم ${String(n).padStart(2, '0')}`;
    this.sb = makeClient(() => M.sim.requests++, this); this.token = crypto.randomUUID();
    this.team = null; this.queue = []; this.netDown = false; this.asleep = false; this.connected = false; this.ended = false;
    this.seen = new Set(); this.answered = new Map();
  }
  async join() {
    const { data: ex, error: fe } = await this.sb.from('judges').select('*').eq('name', this.name).eq('session_id', SID).maybeSingle();
    if (fe) throw fe;
    const now = new Date().toISOString();
    const { data, error } = ex ? await this.sb.from('judges').update({ judge_token: this.token, last_seen_at: now }).eq('id', ex.id).select().single()
      : await this.sb.from('judges').insert({ name: this.name, judge_token: this.token, session_id: SID, last_seen_at: now }).select().single();
    if (error) throw error;
    this.id = data.id;
    const { data: s } = await this.sb.from('sessions').select('current_team_id, status').eq('session_id', SID).single();
    this.initialTeam = s?.current_team_id ?? null;
  }
  poll = async () => {
    const { data, error } = await this.sb.from('sessions').select('current_team_id, status').eq('session_id', SID).maybeSingle();
    if (error || !data) throw error || new Error('session missing');
    this.apply(data.current_team_id, data.status, 'poll');
  };
  subscribe() {
    this.ch = new Channels(this, this.sb, [
      { name: `session-${SID}`, configure: (c) => c.on('broadcast', { event: 'team-change' }, (m) => { const p = m.payload || {}; this.apply(p.currentTeam, p.status || 'active', 'broadcast'); }) },
      { name: `session-row-${SID}`, configure: (c) => c.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `session_id=eq.${SID}` }, (p) => this.apply(p.new.current_team_id, p.new.status, 'dbEvent')) },
    ], this.poll, () => { this.poll().catch(() => {}); this.flush(); });
    this.ch.start();
    this.pollTimer = setInterval(() => { if (!this.ch.allJoined()) this.poll().catch(() => {}); }, 4000);
    this.queueTimer = setInterval(() => this.flush(), 8000);
    this.presenceTimer = setInterval(() => { this.sb.from('judges').update({ last_seen_at: new Date().toISOString() }).eq('id', this.id).then(() => {}, () => {}); }, 60000);
    this.connected = true;
  }
  disconnect() { clearInterval(this.pollTimer); clearInterval(this.queueTimer); clearInterval(this.presenceTimer); this.ch?.stop(); try { this.sb.realtime.disconnect(); } catch { /* gone */ } this.connected = false; }
  async rejoin() {
    const { data, error } = await this.sb.from('judges').select('id').eq('name', this.name).eq('judge_token', this.token).single();
    if (error) recordError(`${this.label}:rejoin`, error); else this.id = data.id;
    this.subscribe();
    await this.flush();
    await this.poll().catch((e) => recordError(`${this.label}:rejoinPoll`, e));
  }
  apply(team, status, path) {
    if (status === 'completed') { this.ended = true; return; }
    if (!team || team === this.team || this.asleep) return;
    this.team = team;
    if (!this.seen.has(team)) {
      this.seen.add(team);
      const plan = ROUND_PLAN.get(team);
      M.sim.firstPath[path]++;
      if (plan) M.sim.delivery[path].push(Date.now() - plan.clickAt);
    }
    this.answerTeam(team).catch((e) => recordError(`${this.label}:answer`, e));
  }
  killSocket() {
    M.sim.socketKills++; const s = Date.now();
    this.sb.realtime.disconnect();
    const iv = setInterval(() => { if (this.ch?.joined(`session-${SID}`)) { M.sim.socketRecoveredMs.push(Date.now() - s); clearInterval(iv); } else if (Date.now() - s > 180000 || !this.connected) clearInterval(iv); }, 500);
  }
  async reload() {
    M.sim.reloads++; this.abort = true; this.disconnect();
    await sleep(1500 + Math.random() * 2500);
    while (this.busy) await sleep(50);
    this.abort = false; this.team = null;
    await this.rejoin();
  }
  /** Laptop closed / iPad asleep: nothing runs, nothing is answered. */
  async sleepFor(ms) {
    this.asleep = true; this.abort = true; this.disconnect();
    await sleep(ms);
    while (this.busy) await sleep(50);
    this.asleep = false; this.abort = false; this.team = null;
    await this.rejoin();
  }
  /** Venue Wi-Fi down: requests fail, the judge keeps answering into the queue. */
  netOff() { this.netDown = true; this.disconnect(); }
  async netOn() { this.netDown = false; await this.rejoin(); }
  enqueue(qi, ci, extra) {
    const team = this.team; const ch = this.choices[qi][ci];
    if (!this.answered.has(team)) this.answered.set(team, new Set());
    this.answered.get(team).add(qi);
    ledgerSet(this, team, qi, ch.text, extra);
    const key = `${team}|${QIDS[qi]}`;
    this.queue = this.queue.filter((i) => i.key !== key);
    this.queue.push({ key, session_id: SID, team_id: team, judge_id: this.id, question_id: QIDS[qi], choice_id: ch.id, answer: ch.text, offline: this.netDown });
    if (this.netDown) M.sim.queuedOffline++;
  }
  async flush() {
    if (this.flushing || this.netDown || !this.queue.length) return;
    this.flushing = true;
    try {
      while (this.queue.length && !this.netDown) {
        const it = this.queue[0]; const s = Date.now();
        const { error } = await this.sb.from('answers').upsert(
          { session_id: it.session_id, team_id: it.team_id, judge_id: it.judge_id, question_id: it.question_id, choice_id: it.choice_id, answer: it.answer, updated_at: new Date().toISOString() },
          { onConflict: 'session_id,team_id,judge_id,question_id' }).select('id').single();
        if (error) { if (!this.netDown) { M.sim.failed++; recordError(`${this.label}:upsert`, error); } break; }
        M.sim.answerMs.push(Date.now() - s); M.sim.written++;
        if (it.offline) M.sim.replayed++;
        if (this.queue[0] === it) this.queue.shift(); else this.queue = this.queue.filter((x) => x !== it);
      }
    } finally { this.flushing = false; }
  }
  async answerTeam(team) {
    if (this.busy) return;
    this.busy = true;
    const ti = TEAMS.indexOf(team);
    try {
      const plan = ROUND_PLAN.get(team) || { clickAt: Date.now() };
      const startAt = plan.burstAt ?? (plan.clickAt + ROUND_MS * (0.08 + Math.random() * 0.55));
      while (Date.now() < startAt) { if (this.team !== team || this.ended || this.abort) return; await sleep(Math.min(1000, startAt - Date.now())); }
      const done = this.answered.get(team) || new Set();
      const burst = Boolean(plan.burstAt);
      for (let qi = 0; qi < QIDS.length; qi++) {
        if (this.ended || this.team !== team || this.abort) break;
        if (done.has(qi)) continue;
        this.enqueue(qi, pickIndex(ti), { outage: VENUE_OUTAGE });
        if (burst) this.flush(); else await this.flush();
        if (!burst && Math.random() < 0.08) { await sleep(5000 + Math.random() * 20000 * PACE); if (this.team !== team || this.abort) break; this.enqueue(qi, pickIndex(ti), { outage: VENUE_OUTAGE }); await this.flush(); }
        if (!burst) await sleep(Date.now() > plan.clickAt + 0.8 * ROUND_MS ? 300 : gapMs());
      }
      if (burst) { while (this.flushing) await sleep(20); await this.flush(); }
    } finally {
      this.busy = false;
      if (!this.ended && !this.abort && !this.asleep && this.team && this.team !== team) this.answerTeam(this.team).catch((e) => recordError(`${this.label}:answer`, e));
    }
  }
}

// ========================================================= BROWSER JUDGE ====

const DEVICE = (() => { const { defaultBrowserType, ...d } = devices['iPad Pro 11']; return d; })();
const ENGINES = {};               // name -> Browser (relaunched if it dies)
async function engine(name) {
  if (ENGINES[name]?.isConnected()) return ENGINES[name];
  const b = name === 'webkit' ? await webkit.launch({ headless: !CFG.headed }) : await chromium.launch({ headless: !CFG.headed });
  b.on('disconnected', () => { if (!SHUTTING_DOWN) { recordError(`browser:${name}`, 'browser process disconnected'); M.browser.crashes.push({ at: clock(), engine: name }); } });
  ENGINES[name] = b;
  return b;
}
let SHUTTING_DOWN = false;
// Safari fires visibilitychange on lock/unlock; headless pages are always "visible", so it is simulated
const VIS_HIDDEN = () => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); };
const VIS_VISIBLE = () => { delete document.visibilityState; delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); };
/** Stop all JavaScript in the page (timers, sockets, fetch callbacks), like a locked iPad. Page.setWebLifecycleState does nothing on a visible headless page. */
const freezeJs = async (cdp) => { await cdp.send('Debugger.enable'); await cdp.send('Debugger.pause'); };
const unfreezeJs = async (cdp) => { await cdp.send('Debugger.resume').catch(() => {}); await cdp.send('Debugger.disable').catch(() => {}); };
const VIS_LOG = () => { window.__vis = []; document.addEventListener('visibilitychange', () => window.__vis.push(`${Math.round(performance.now() / 1000)}s:${document.visibilityState}`)); };

class BrowserJudge {
  constructor(n, engineName, label, name) {
    Object.assign(this, { n, engineName, label, name });
    this.netOffline = false; this.rtBlocked = false; this.slowMs = 0; this.sockets = new Set(); this.dialogs = []; this.busy = false; this.asleep = false; this.dead = false;
  }
  get isChromium() { return this.engineName === 'chromium'; }
  async context(storageState) {
    const browser = await engine(this.engineName);
    this.ctx = await browser.newContext({ ...DEVICE, locale: 'ar-SA', timezoneId: 'Asia/Riyadh', ...(storageState ? { storageState } : {}) });
    await this.ctx.addInitScript(VIS_LOG);
    this.sockets = new Set();
    await this.ctx.routeWebSocket(/supabase\.co\/realtime/, (ws) => {
      if (this.netOffline || this.rtBlocked) { ws.close({ code: 4000, reason: 'offline' }); return; }
      const server = ws.connectToServer(); const rec = { ws, server, zombie: false }; this.sockets.add(rec);
      ws.onMessage((m) => { if (!rec.zombie) server.send(m); });
      server.onMessage((m) => { if (!rec.zombie) ws.send(m); });
      ws.onClose(() => { this.sockets.delete(rec); try { server.close(); } catch { /* gone */ } try { ws.close(); } catch { /* done */ } });  // complete the page's own close (else it stays CLOSING forever)
      server.onClose(() => { if (rec.zombie) return; this.sockets.delete(rec); try { ws.close(); } catch { /* gone */ } });
    });
    // Slow Wi-Fi: delay on the way out and on the way back
    await this.ctx.route(/supabase\.co\/rest\/v1\//, async (route) => {
      if (!this.slowMs) return route.continue();
      const d = this.slowMs * (0.6 + Math.random() * 0.8);
      await sleep(d * 0.4);
      try { const resp = await route.fetch(); await sleep(d * 0.6); await route.fulfill({ response: resp }); } catch { await route.abort().catch(() => {}); }
    });
  }
  watch(page) {
    page.on('dialog', (d) => { const m = d.message(); this.dialogs.push(m); M.browser.dialogs.push({ at: clock(), judge: this.label, message: m.slice(0, 140) }); d.accept().catch(() => {}); });
    page.on('pageerror', (e) => M.browser.pageErrors.push({ at: clock(), judge: this.label, e: String(e).slice(0, 200) }));
    page.on('crash', () => { this.crashed = true; M.browser.crashes.push({ at: clock(), judge: this.label }); recordError(`${this.label}:crash`, 'page crashed'); });
    page.on('console', (m) => { if (m.type() === 'error' && M.browser.consoleErrors.length < 3000) M.browser.consoleErrors.push({ at: clock(), judge: this.label, offline: this.netOffline || this.rtBlocked || this.asleep, text: m.text().slice(0, 160) }); });
    page.on('requestfailed', (r) => { if (!this.netOffline && !this.asleep && M.browser.failedRequests.length < 3000) M.browser.failedRequests.push({ at: clock(), judge: this.label, url: r.url().replace(/^https:\/\/[^/]+/, '').slice(0, 70), err: r.failure()?.errorText }); });
    page.on('requestfinished', (r) => {
      if (!r.url().includes('supabase.co')) return;
      M.browser.requests++;
      if (r.method() === 'POST' && r.url().includes('/rest/v1/answers') && !this.slowMs) { const tm = r.timing(); if (tm.responseEnd > 0) M.browser.answerPostMs.push(tm.responseEnd); }
    });
  }
  async open() {
    this.page = await this.ctx.newPage(); this.crashed = false;
    this.watch(this.page);
    if (this.isChromium) { this.cdp = await this.ctx.newCDPSession(this.page); await this.cdp.send('Performance.enable').catch(() => {}); }
    const s = Date.now();
    await this.page.goto(`${BASE}/judge/${SID}`, { waitUntil: 'load', timeout: 60000 });
    M.browser.pageLoadMs.push(Date.now() - s);
  }
  async join(name = this.name) {
    const s = Date.now();
    await this.page.locator('#judgeName').waitFor({ timeout: 30000 });
    // Live site: judges pick their name from a dropdown (<select>, option value = name).
    // On bad Wi-Fi the page falls back to a text input, so support both. Wait until the
    // field is enabled (the roster has loaded) before choosing.
    await this.page.locator('#judgeName:not([disabled])').waitFor({ timeout: 30000 });
    const nameTag = await this.page.locator('#judgeName').evaluate((el) => el.tagName.toLowerCase());
    if (nameTag === 'select') await this.page.selectOption('#judgeName', name);
    else await this.page.fill('#judgeName', name);
    await sleep(700);
    this.lastJoinWarning = await this.page.locator('.alert-warning').textContent({ timeout: 1000 }).catch(() => null);
    await this.page.click('button:has-text("انضمام للجلسة")');
    await this.page.locator('.judge-team-banner').waitFor({ timeout: 30000 });
    M.browser.joinMs.push(Date.now() - s);
    this.id = await this.judgeId();
  }
  async judgeId() { return this.page.evaluate((sid) => { try { return JSON.parse(localStorage.getItem(`judge_${sid}`)).id; } catch { return null; } }, SID); }
  async shownTeam() { return (await this.page.locator('.judge-team-banner .team-name').textContent({ timeout: 2000 }).catch(() => ''))?.trim(); }
  async waitTeam(team, timeout = 60000) { return waitFor(async () => (await this.shownTeam()) === team && (await this.page.locator('.question-block').count()) > 0, timeout, 100); }
  async ended() { return (await this.page.locator('h3:has-text("انتهت جلسة التحكيم")').count().catch(() => 0)) > 0; }
  async tap(qi, ci, team, extra = {}) {
    await this.page.locator('.question-block').nth(qi).locator('.answer-btn').nth(ci).click({ timeout: 15000 });
    ledgerSet(this, team, qi, CHOICES[ci].text, { slow: this.slowMs > 0, outage: VENUE_OUTAGE && this.netOffline, ...extra });
    this.cur ||= new Map(); this.cur.set(`${team}|${qi}`, ci);
  }
  async answerQs(team, qis, clickAt, { burst = false, quickP } = {}) {
    const ti = TEAMS.indexOf(team);
    const qp = quickP ?? (this.slowMs ? 0.3 : 0.05);
    for (const qi of qis) {
      if ((await this.shownTeam()) !== team) return false;
      const ci = pickIndex(ti);
      await this.tap(qi, ci, team);
      if (!burst && Math.random() < qp) { await sleep(300 + Math.random() * 600); await this.tap(qi, pickIndex(ti, ci), team, { quick: true }); M.browser.quickChanges++; }
      await sleep(burst ? 60 : (Date.now() > clickAt + 0.8 * ROUND_MS ? 400 : gapMs()));
    }
    return true;
  }
  async submit(team) {
    const before = this.dialogs.length;
    await this.page.click('button:has-text("إرسال الإجابات النهائية")', { timeout: 5000 }).catch(() => {});
    await sleep(600);
    const d = this.dialogs.slice(before).find((m) => m.includes('متبقي'));
    if (!d) return;
    // a question shows no selection although it was tapped: tap it again, like a judge would
    const sel = await this.selectedTexts();
    const fixed = [];
    for (let qi = 0; qi < QIDS.length; qi++) {
      if (sel[qi]) continue;
      const prev = LEDGER.get(`${this.id}|${team}|${QIDS[qi]}`);
      const ci = prev ? CHOICES.findIndex((c) => c.text === prev.text) : pickIndex(TEAMS.indexOf(team));
      await this.tap(qi, ci, team); fixed.push(qi + 1);
    }
    M.browser.missingOnSubmit.push({ at: clock(), judge: this.label, team, message: d.slice(0, 60), retappedQuestions: fixed, slow: this.slowMs > 0 });
    await this.page.click('button:has-text("إرسال الإجابات النهائية")', { timeout: 5000 }).catch(() => {});
  }
  async pending() {
    return this.page.evaluate((prefix) => { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(prefix)) return JSON.parse(localStorage.getItem(k)).length; } return 0; }, `answerQueue_${SID}_`).catch(() => -1);
  }
  async drained(timeout = 60000) { return waitFor(async () => (await this.pending()) === 0, timeout, 300); }
  async selectedTexts() { return this.page.$$eval('.question-block', (bs) => bs.map((b) => b.querySelector('.answer-btn.selected div')?.textContent.trim() ?? null)).catch(() => []); }
  async chip() { return (await this.page.locator('.conn-chip').first().textContent({ timeout: 1500 }).catch(() => ''))?.trim(); }
  async goOffline() { this.netOffline = true; await this.ctx.setOffline(true); for (const rec of [...this.sockets]) if (!rec.zombie) { try { rec.ws.close({ code: 4000, reason: 'network lost' }); } catch { /* gone */ } } }
  async goOnline() { this.netOffline = false; await this.ctx.setOffline(false); }
  async blockRealtime(on) { this.rtBlocked = on; if (on) for (const rec of [...this.sockets]) { try { rec.ws.close({ code: 1006, reason: 'realtime blocked' }); } catch { /* gone */ } } }
  /** iPad sleeps: JS frozen, the open socket goes silent (half-open). kind 'lock' also drops Wi-Fi for 2 s on wake. */
  async sleepDevice(kind = 'lock') {
    if (!this.isChromium) throw new Error('sleep needs Chromium');
    this.sleepKind = kind; this.sleptAt = Date.now();
    if (kind === 'lock') await this.page.evaluate(VIS_HIDDEN).catch(() => {});
    this.asleep = true;
    for (const rec of this.sockets) rec.zombie = true;
    await freezeJs(this.cdp);
  }
  async wakeDevice() {
    if (this.sleepKind === 'lock') { this.netOffline = true; await this.ctx.setOffline(true); }
    await unfreezeJs(this.cdp);
    this.asleep = false;
    const wokeAt = Date.now();
    if (this.sleepKind === 'lock') { await this.page.evaluate(VIS_VISIBLE).catch(() => {}); await sleep(2000); this.netOffline = false; await this.ctx.setOffline(false); }
    return wokeAt;
  }
  async visLog() { return this.page.evaluate(() => (window.__vis || []).slice(-6)).catch(() => []); }
  /** Battery dies: the page is gone at once; what was in localStorage survives on the device. */
  async die() { this.storageAtDeath = await this.ctx.storageState().catch(() => this.lastStorage); this.dead = true; await this.ctx.close().catch(() => {}); }
  async revive() { await this.context(this.storageAtDeath); this.netOffline = false; this.dead = false; await this.open(); }
  async snapshotStorage() { if (!this.dead && !this.asleep && this.ctx) this.lastStorage = await this.ctx.storageState().catch(() => this.lastStorage); }
  recordDelivery(r, clickAt, tag) {
    const ms = Date.now() - clickAt;
    tag = tag ?? (this.rtBlocked ? 'realtime blocked on purpose' : this.slowMs ? 'slow Wi-Fi' : undefined);
    M.browser.deliveryMs.push(ms); M.browser.deliverySamples.push({ round: r, judge: this.label, ms, tag });
    if (ms > 3000) log(`  slow team change: ${this.label} saw team ${r} after ${ms} ms${tag ? ` (${tag})` : ''}`);
    return ms;
  }
  async ensure() {
    if (this.dead || this.asleep) return;
    if (this.crashed || !ENGINES[this.engineName]?.isConnected() || this.page?.isClosed()) {
      log(`  ${this.label}: page/browser gone, reopening from the device storage`);
      await this.ctx?.close().catch(() => {});
      await this.context(this.lastStorage); await this.open();
    }
  }
  async sample() {
    const out = { label: this.label };
    if (this.dead) return { ...out, state: 'dead' };
    if (this.asleep) return { ...out, state: 'asleep' };
    try {
      out.chip = await this.chip(); out.pending = await this.pending(); out.offline = this.netOffline || this.rtBlocked; out.slow = this.slowMs > 0;
      out.dom = await Promise.race([this.page.evaluate(() => document.getElementsByTagName('*').length), sleep(3000).then(() => null)]);
      if (this.cdp) { const m = await Promise.race([this.cdp.send('Performance.getMetrics'), sleep(3000).then(() => null)]); if (m) { const g = (n) => m.metrics.find((x) => x.name === n)?.value; out.heapMB = +(g('JSHeapUsedSize') / 1048576).toFixed(1); out.listeners = g('JSEventListeners'); out.nodes = g('Nodes'); } }
    } catch (e) { out.error = String(e.message).slice(0, 80); }
    return out;
  }
  /** One normal round: wait for the team, answer at this judge's own pace, submit. */
  async normal(team, clickAt, r, opts = {}) {
    const seenIn = await this.waitTeam(team, 90000);
    if (seenIn === null) { recordError(`${this.label}:r${r}`, `team ${team} not shown within 90 s (shows "${await this.shownTeam()}")`); return; }
    if (!opts.noDelivery) this.recordDelivery(r, clickAt, opts.tag);
    const plan = ROUND_PLAN.get(team) || {};
    const startAt = opts.startAt ?? plan.burstAt ?? (clickAt + ROUND_MS * (0.08 + Math.random() * 0.5));
    while (Date.now() < startAt) { await sleep(Math.min(2000, startAt - Date.now())); if ((await this.shownTeam()) !== team) return; }
    const already = new Set(opts.skip || []);
    await this.answerQs(team, [0, 1, 2, 3, 4].filter((qi) => !already.has(qi)), clickAt, { burst: Boolean(plan.burstAt) });
    if (Math.random() < 0.05 && !plan.burstAt) { await sleep(gapMs()); if ((await this.shownTeam()) === team) { const qi = Math.floor(Math.random() * 5); await this.tap(qi, pickIndex(TEAMS.indexOf(team)), team); } }
    await this.submit(team);
  }
}

// ================================================================= HOST ====

class HostPage {
  constructor(session) { this.session = session; this.netOffline = false; this.sockets = new Set(); this.asleep = false; }
  async open(storageState) {
    const browser = await engine('chromium');
    this.ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ar-SA', timezoneId: 'Asia/Riyadh', ...(storageState ? { storageState } : {}) });
    if (!storageState) await this.ctx.addInitScript(([k, v]) => { if (!localStorage.getItem(k)) localStorage.setItem(k, v); }, [`sb-${REF}-auth-token`, JSON.stringify(this.session)]);
    await this.ctx.addInitScript(VIS_LOG);
    await this.ctx.routeWebSocket(/supabase\.co\/realtime/, (ws) => {
      if (this.netOffline) { ws.close({ code: 4000, reason: 'offline' }); return; }
      const server = ws.connectToServer(); const rec = { ws, server, zombie: false }; this.sockets.add(rec);
      ws.onMessage((m) => { if (!rec.zombie) server.send(m); }); server.onMessage((m) => { if (!rec.zombie) ws.send(m); });
      ws.onClose(() => { this.sockets.delete(rec); try { server.close(); } catch { /* gone */ } try { ws.close(); } catch { /* done */ } });  // complete the page's own close (else it stays CLOSING forever)
      server.onClose(() => { if (rec.zombie) return; this.sockets.delete(rec); try { ws.close(); } catch { /* gone */ } });
    });
    this.page = await this.ctx.newPage(); this.crashed = false;
    this.cdp = await this.ctx.newCDPSession(this.page); await this.cdp.send('Performance.enable').catch(() => {});
    this.page.on('crash', () => { this.crashed = true; M.browser.crashes.push({ at: clock(), judge: 'host' }); });
    this.page.on('dialog', (d) => { M.host.dialogs.push({ at: clock(), round: this.round, type: d.type(), message: d.message().slice(0, 400) }); d.accept().catch(() => {}); });
    this.page.on('console', (m) => { if (m.type() === 'error' && M.host.consoleErrors.length < 2000) M.host.consoleErrors.push({ at: clock(), offline: this.netOffline || this.asleep, text: m.text().slice(0, 160) }); });
    this.page.on('requestfailed', (r) => { if (!this.netOffline && !this.asleep && r.url().includes('supabase.co') && M.host.failedRequests.length < 2000) M.host.failedRequests.push({ at: clock(), url: r.url().replace(/^https:\/\/[^/]+/, '').slice(0, 70), err: r.failure()?.errorText }); });
    this.page.on('response', (r) => {
      const u = r.url(); if (!u.includes('supabase.co')) return;
      if (u.includes('/auth/v1/token') && u.includes('refresh_token')) M.host.tokenRefreshes++;
      if (r.status() === 401) M.host.http401.push({ at: clock(), url: u.replace(/^https:\/\/[^/]+/, '').slice(0, 70) });
    });
    this.page.on('requestfinished', (r) => {
      const u = r.url(); if (!u.includes('supabase.co')) return;
      M.host.requests++;
      const tm = r.timing(); if (!(tm.responseEnd > 0)) return;
      if (u.includes('/rpc/session_leaderboard')) M.host.rpc.leaderboard.push(tm.responseEnd);
      else if (u.includes('/rpc/session_team_progress')) M.host.rpc.progress.push(tm.responseEnd);
      else if (r.method() === 'GET' && u.includes('/rest/v1/answers')) M.host.rpc.teamAnswers.push(tm.responseEnd);
    });
    await this.page.goto(`${BASE}/host/${SID}/control`, { waitUntil: 'load', timeout: 60000 });
    await this.page.locator('.btn-group button').first().waitFor({ timeout: 30000 });
  }
  teamText() { return this.page.locator('.team-display .team-name').first().textContent({ timeout: 3000 }).then((t) => t.trim()).catch(() => ''); }
  badge() { return this.page.locator('.badge', { hasText: 'أكملوا' }).first().textContent({ timeout: 1000 }).then((t) => t.trim()).catch(() => ''); }
  nextBtn() { return this.page.locator('.btn-group button.btn-primary', { hasText: 'التالي' }); }
  async waitShows(team, timeout = 20000) { return waitFor(async () => (await this.teamText()) === team, timeout, 100); }
  async goOffline() { this.netOffline = true; await this.ctx.setOffline(true); for (const rec of [...this.sockets]) if (!rec.zombie) { try { rec.ws.close({ code: 4000, reason: 'network lost' }); } catch { /* gone */ } } }
  async goOnline() { this.netOffline = false; await this.ctx.setOffline(false); }
  /** Laptop lid closed: page hidden, JavaScript stopped, socket left half-open. */
  async sleepDevice() { this.sleptAt = Date.now(); await this.page.evaluate(VIS_HIDDEN).catch(() => {}); this.asleep = true; for (const rec of this.sockets) rec.zombie = true; await freezeJs(this.cdp); }
  /** Lid opened: JavaScript resumes, Wi-Fi takes 2 s to rejoin, page visible again. */
  async wakeDevice() { this.netOffline = true; await this.ctx.setOffline(true); await unfreezeJs(this.cdp); this.asleep = false; await this.page.evaluate(VIS_VISIBLE).catch(() => {}); await sleep(2000); this.netOffline = false; await this.ctx.setOffline(false); }
  async snapshotStorage() { if (!this.asleep && this.ctx) this.lastStorage = await this.ctx.storageState().catch(() => this.lastStorage); }
  async ensure() {
    if (this.asleep) return;
    if (this.crashed || !ENGINES.chromium?.isConnected() || this.page?.isClosed()) { log('  host page/browser gone, reopening'); await this.ctx?.close().catch(() => {}); await this.open(this.lastStorage); }
  }
  /** Click start / next until the host screen shows the team (a host retries after an error). */
  async advance(r, team) {
    const s = Date.now(); let attempts = 0;
    while (attempts < 6) {
      attempts++;
      const d0 = M.host.dialogs.length;
      try {
        if (r === 1) await this.page.click('button:has-text("بدء التحكيم")', { timeout: 15000 }); else await this.nextBtn().click({ timeout: 15000 });
      } catch (e) { recordError(`host:click r${r}`, e); }
      const ms = await this.waitShows(team, 20000);
      if (ms !== null) {
        const total = Date.now() - s;
        if (attempts === 1) M.host.clickToHostMs.push(total);
        else M.host.retries.push({ round: r, attempts, ms: total, alerts: M.host.dialogs.slice(d0).filter((d) => d.type === 'alert').map((d) => d.message) });
        return { ms: total, attempts };
      }
      const alerts = M.host.dialogs.slice(d0).filter((d) => d.type === 'alert').map((d) => d.message);
      log(`  host: team ${r} not shown after click ${attempts}${alerts.length ? ` (alert: ${alerts.join(' | ')})` : ''}, retrying in 10 s`);
      await sleep(10000);
    }
    M.host.retries.push({ round: r, attempts, ms: null });
    return { ms: null, attempts };
  }
  async sample() {
    if (this.asleep) return { label: 'host', state: 'asleep' };
    const out = { label: 'host' };
    try {
      out.team = await this.teamText(); out.badge = await this.badge();
      out.chip = (await this.page.locator('.conn-chip').first().textContent({ timeout: 1500 }).catch(() => ''))?.trim();
      const m = await Promise.race([this.cdp.send('Performance.getMetrics'), sleep(3000).then(() => null)]);
      if (m) { const g = (n) => m.metrics.find((x) => x.name === n)?.value; out.heapMB = +(g('JSHeapUsedSize') / 1048576).toFixed(1); out.listeners = g('JSEventListeners'); out.nodes = g('Nodes'); }
    } catch (e) { out.error = String(e.message).slice(0, 80); }
    return out;
  }
}

// ================================================================= SETUP ====

async function adminSession() {
  const svc = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await svc.auth.admin.generateLink({ type: 'magiclink', email: ADMIN_EMAIL });
  if (error) throw error;
  const anon = makeClient();
  const { data: v, error: ve } = await anon.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: 'magiclink' });
  if (ve) throw ve;
  return v.session;
}

// real data = everything that is not a tagged test session/bank (any run, so overlapping test runs do not disturb it)
const FINGERPRINT_SQL = `
  select 'sessions' t, count(*)::int n, md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) h from sessions x where session_id not like 'lt%'
  union all select 'session_teams', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.session_id, x.name), '')) from session_teams x where session_id not like 'lt%'
  union all select 'session_questions', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.session_id, x.question_id), '')) from session_questions x where session_id not like 'lt%'
  union all select 'judges', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from judges x where coalesce(session_id, '') not like 'lt%'
  union all select 'answers', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from answers x where coalesce(session_id, '') not like 'lt%'
  union all select 'session_results', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from session_results x where session_id not like 'lt%'
  union all select 'question_banks', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from question_banks x where name not like 'LT%'
  union all select 'questions', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from questions x where bank_id not in (select id from question_banks where name like 'LT%') or bank_id is null
  union all select 'teams', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from teams x
  union all select 'judge_roster', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from judge_roster x`;
const fingerprint = async () => Object.fromEntries((await q(FINGERPRINT_SQL)).map((r) => [r.t, `${r.n}:${r.h.slice(0, 10)}`]));

async function setup(admin, hostId) {
  // Put the UI judges' names in the live roster so the judge-page dropdown offers them.
  // on conflict do nothing: never touch a name that is already there; cleanup removes
  // only the ones this run actually inserted (ROSTER_ADDED).
  ROSTER_ADDED = (await q(
    `insert into judge_roster (name, organization, display_order)
       select n, $2, 1000 + ord from unnest($1::text[]) with ordinality u(n, ord)
     on conflict (name) do nothing returning name`,
    [BROWSER_JUDGE_NAMES, `${TAG} اختبار`])).map((r) => r.name);
  const { data: bankId, error: be } = await admin.rpc('create_question_bank', { p_name: `${TAG} بنك ماراثون مياهثون`, p_questions: CRITERIA.map((c) => ({ ...c, choices: CHOICES })) });
  if (be) throw be;
  const { data: qrows, error: qe } = await admin.from('questions').select('id, text, question_choices(id, text, weight, position)').eq('bank_id', bankId);
  if (qe) throw qe;
  const questions = CRITERIA.map((c) => qrows.find((r) => r.text === c.text)).map(({ question_choices, ...r }) => ({ ...r, choices: question_choices.sort((a, b) => a.position - b.position) }));
  const { error: se } = await admin.from('sessions').insert({ name: `${TAG} load test session — ماراثون ${CFG.hours} ساعة ${CFG.judges}×${T}`, session_id: SID, host_token: crypto.randomUUID(), host_id: hostId, status: 'active', current_team_index: 0, current_team_id: null, total_points: 100 });
  if (se) throw se;
  const { error: te } = await admin.from('session_teams').insert(TEAMS.map((name, position) => ({ session_id: SID, name, position, track: trackOf(position) })));
  if (te) throw te;
  const { error: sqe } = await admin.from('session_questions').insert(questions.map((qn, position) => ({ session_id: SID, question_id: qn.id, position })));
  if (sqe) throw sqe;
  return questions;
}

async function cleanup() {
  const out = {};
  for (const [k, sql] of [['answers', 'delete from answers where session_id=$1'], ['session_results', 'delete from session_results where session_id=$1'], ['judges', 'delete from judges where session_id=$1'], ['sessions', 'delete from sessions where session_id=$1']]) out[k] = (await q(`with d as (${sql} returning 1) select count(*)::int n from d`, [SID]))[0].n;
  out.questions = (await q('with d as (delete from questions where bank_id in (select id from question_banks where name like $1) returning 1) select count(*)::int n from d', [`${TAG}%`]))[0].n;
  out.question_banks = (await q('with d as (delete from question_banks where name like $1 returning 1) select count(*)::int n from d', [`${TAG}%`]))[0].n;
  out.judge_roster = ROSTER_ADDED.length
    ? (await q('with d as (delete from judge_roster where name = any($1) returning 1) select count(*)::int n from d', [ROSTER_ADDED]))[0].n
    : 0;
  return out;
}

// ============================================================= TELEMETRY ====

let sims = []; let bjs = []; let host = null;
async function telemetry() {
  const row = { at: clock(), min: +((Date.now() - t0) / 60000).toFixed(1) };
  try {
    const conns = await q(`select coalesce(usename,'(bg)') u, coalesce(application_name,'') a, count(*)::int n from pg_stat_activity group by 1,2`);
    const c = { total: 0, postgrest: 0, supavisor: 0, realtime: 0, other: 0 };
    for (const x of conns) { c.total += x.n; const k = x.a.startsWith('PostgREST') ? 'postgrest' : (x.a === 'Supavisor' || x.u === 'pgbouncer') ? 'supavisor' : /realtime/i.test(x.u + x.a) ? 'realtime' : 'other'; c[k] += x.n; }
    row.db = c;
    const [a] = await q('select count(*)::int n from answers where session_id=$1', [SID]);
    row.answers = a.n;
  } catch (e) { row.dbError = e.message; }
  const s = performance.now();
  try { const r = await fetch(`${SUPABASE_URL}/rest/v1/sessions?select=current_team_id&session_id=eq.${SID}`, { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` }, signal: AbortSignal.timeout(15000) }); row.restMs = Math.round(performance.now() - s); row.restStatus = r.status; await r.text(); }
  catch (e) { row.restMs = null; row.restError = String(e.cause?.code || e.message).slice(0, 60); }
  row.pages = await Promise.all([host, ...bjs].filter(Boolean).map((p) => p.sample().catch((e) => ({ label: p.label, error: e.message }))));
  row.sims = { connected: sims.filter((x) => x.connected).length, joined: sims.filter((x) => x.ch?.allJoined()).length, asleep: sims.filter((x) => x.asleep).length, queued: sims.reduce((n, x) => n + x.queue.length, 0) };
  row.nodeRssMB = Math.round(process.memoryUsage().rss / 1048576);
  row.power = power();
  if (row.power && !row.power.ac && row.power.pct !== null && row.power.pct <= 12 && !ABORT) { ABORT = `this Mac is on battery at ${row.power.pct}%`; log(`ABORT: ${ABORT}: ending the event early so the test can finish and clean up`); }
  M.telemetry.push(row);
  for (const p of [host, ...bjs]) await p?.snapshotStorage?.().catch(() => {});
}

// ============================================================= SCENARIOS ====

const scenario = (id, title, ok, details) => { M.scenarios.push({ id, title, status: ok === 'INFO' ? 'INFO' : ok ? 'PASS' : 'FAIL', details, at: clock() }); check(id, title, ok, details); };
const byLabel = (l) => bjs.find((b) => b.label === l);
const bgTasks = new Set();
const bg = (name, fn) => { const p = (async () => { try { await fn(); } catch (e) { recordError(name, e); scenario(name, `${name} crashed`, false, String(e.message).slice(0, 200)); } })(); bgTasks.add(p); p.finally(() => bgTasks.delete(p)); return p; };
const nextClick = (r) => new Promise((resolve) => { (CLICK_WAITERS[r + 1] ||= []).push(resolve); });
const CLICK_WAITERS = {};

/** Runs every browser judge's part for round r (normal judging or its fault). */
function judgeRound(b, r, team, clickAt) {
  if (b.busy || b.dead || b.asleep) return null;
  b.busy = true;
  return (async () => {
    try {
      await b.ensure();
      const role = ROLES[`${b.label}@${r}`];
      if (role) await role(b, r, team, clickAt); else await b.normal(team, clickAt, r);
    } catch (e) { recordError(`${b.label}:r${r}`, e); } finally { b.busy = false; }
  })();
}

const ROLES = {};
const role = (label, r, fn) => { ROLES[`${label}@${r}`] = fn; };

function defineRoles() {
  // S01 reload mid-answer
  role('W1', F.reload, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt);
    await sleep(ROUND_MS * 0.1);
    await b.answerQs(team, [0, 1], clickAt, { quickP: 0 });
    const s = Date.now();
    await b.page.reload({ waitUntil: 'load' });
    const back = await b.waitTeam(team, 30000); await sleep(2000);
    const sel = await b.selectedTexts();
    const kept = [0, 1].every((qi) => sel[qi] === LEDGER.get(`${b.id}|${team}|${QIDS[qi]}`)?.text);
    await b.answerQs(team, [2, 3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    scenario('S01', 'iPad page reloaded mid-answer: same team, earlier answers still selected', back !== null && kept, { selectedAfterReload: sel.slice(0, 2), ms: Date.now() - s });
  });
  // S02 internet lost 45 s mid-answer
  role('W2', F.shortOffline, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.1);
    await b.answerQs(team, [0], clickAt, { quickP: 0 });
    await b.goOffline();
    await b.answerQs(team, [1, 2, 3, 4], clickAt, { quickP: 0 });
    const waiting = await b.pending();
    const banner = await b.page.locator('.alert-warning').textContent({ timeout: 2000 }).catch(() => '');
    await sleep(dur(0.75));
    await b.goOnline(); const s = Date.now();
    const sent = await b.drained(60000); await b.submit(team);
    scenario('S02', 'Internet lost mid-answer (45 s): answers wait on the iPad, are sent when it is back', waiting === 4 && sent !== null, { waitingWhileOffline: waiting, offlineBanner: banner.includes('لا يوجد اتصال'), sentAfterReconnectMs: sent !== null ? Date.now() - s : null });
  });
  // S03 screen locked 3 min mid-round
  role('C1', F.lock, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.1);
    await b.answerQs(team, [0, 1], clickAt, { quickP: 0 });
    await b.sleepDevice('lock'); await sleep(dur(3)); const woke = await b.wakeDevice();
    const shown = await b.waitTeam(team, 30000);
    await sleep(1500);
    const sel = await b.selectedTexts();
    await b.answerQs(team, [2, 3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    const sent = await b.drained(30000);
    scenario('S03', 'Screen locked 3 min mid-round: on unlock the same team and earlier answers are there, judging continues', shown !== null && sel[0] && sel[1] && sent !== null,
      { sameTeamUsableAfterWakeMs: shown !== null ? Date.now() - woke : null, selectedAfterWake: sel.slice(0, 2), visibilityEvents: await b.visLog() });
  });
  // S04 offline across a team change (multi-round)
  role('W3', F.across, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.4);
    await b.answerQs(team, [0, 1], clickAt, { quickP: 0 });
    await b.goOffline();
    await b.answerQs(team, [2, 3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    const waiting = await b.pending();
    await nextClick(r);
    const nextTeam = TEAMS[r]; const clickNext = ROUND_PLAN.get(nextTeam)?.clickAt;
    const stillOld = await b.shownTeam();
    await sleep(dur(0.5));
    await b.goOnline(); const s = Date.now();
    const sent = await b.drained(60000);
    const caught = await b.waitTeam(nextTeam, 60000);
    const switchedMs = caught !== null ? Date.now() - s : null;
    scenario('S04', 'Offline while the host moves on: finishes the old team offline, sends it on reconnect, jumps to the new team',
      waiting === 3 && stillOld === team && sent !== null && switchedMs !== null, { waitingWhileOffline: waiting, screenWhileOffline: stillOld, sentAfterReconnectMs: sent !== null ? Date.now() - s : null, showedNewTeamAfterMs: switchedMs });
    await b.normal(nextTeam, clickNext, r + 1, { noDelivery: true });
  });
  // S06 rapid changes
  role('W4', F.storm, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.15);
    for (const ci of [0, 4, 2, 2, 1, 1]) { await b.page.locator('.question-block').nth(0).locator('.answer-btn').nth(ci).click({ timeout: 10000 }); ledgerSet(b, team, 0, CHOICES[ci].text, { quick: true }); await sleep(90); }
    await b.answerQs(team, [1, 2, 3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    await b.drained(30000); await sleep(2000);
    const [row] = await q('select answer from answers where session_id=$1 and team_id=$2 and judge_id=$3 and question_id=$4', [SID, team, b.id, QIDS[0]]);
    scenario('S06', 'Answer changed 5 times in half a second (with double taps), normal Wi-Fi: the last choice is stored', row?.answer === CHOICES[1].text, { taps: 'ممتاز→ضعيف→جيد→جيد→جيد جدا→جيد جدا', stored: row?.answer, screen: (await b.selectedTexts())[0] });
  });
  // S09 iPad breaks, spare iPad with the same name
  role('W6', F.spare, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.15);
    await b.answerQs(team, [0, 1], clickAt, { quickP: 0 }); await b.drained(30000);
    const oldId = b.id;
    await b.ctx.close(); b.dead = true;
    await sleep(dur(2));
    await b.context(); b.dead = false; await b.open(); const s = Date.now();
    await b.join(b.name);
    const shown = await b.waitTeam(team, 30000); await sleep(2500);
    const sel = await b.selectedTexts();
    await b.answerQs(team, [2, 3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    scenario('S09', 'iPad breaks; the judge continues on a spare iPad by typing the same name: same judge record, earlier answers shown',
      b.id === oldId && shown !== null && Boolean(sel[0] && sel[1]), { sameJudgeRecord: b.id === oldId, warningOnSpare: b.lastJoinWarning?.trim().slice(0, 60) || null, earlierAnswersShown: sel.slice(0, 2), backJudgingMs: Date.now() - s });
  });
  // S10 internet lost 25 min (multi-round)
  role('W1', F.longOffline, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.15);
    await b.answerQs(team, [0, 1, 2], clickAt, { quickP: 0 });
    await b.goOffline(); const off = Date.now();
    await b.answerQs(team, [3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    const waiting = await b.pending();
    await sleep(dur(25));
    const screenWhileOffline = await b.shownTeam();
    const [cur] = await q('select current_team_id t from sessions where session_id=$1', [SID]);
    await b.goOnline(); const s = Date.now();
    const sent = await b.drained(90000);
    const caught = await b.waitTeam(cur.t, 60000);
    const [{ n }] = await q('select count(*)::int n from answers where session_id=$1 and team_id=$2 and judge_id=$3', [SID, team, b.id]);
    scenario('S10', 'Internet lost for 25 min (host moved on several teams): answers wait, are sent on return, the iPad jumps to the current team',
      waiting === 2 && sent !== null && caught !== null && n === 5, { offlineMinutes: +((s - off) / 60000).toFixed(1), waitingWhileOffline: waiting, screenWhileOffline, hostWasOn: cur.t, sentAfterReturnMs: sent !== null ? Date.now() - s : null, showedCurrentTeamMs: caught !== null ? Date.now() - s : null, storedForOldTeam: n });
    if (!SESSION_ENDED) { const p = ROUND_PLAN.get(cur.t); await b.normal(cur.t, p?.clickAt ?? Date.now(), p?.r, { noDelivery: true, startAt: Date.now() }); }
  });
  // S11 three short screen locks
  role('C2', F.repeatLocks, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.05);
    const wakes = [];
    for (let i = 0; i < 3; i++) {
      await b.answerQs(team, [i], clickAt, { quickP: 0 });
      await b.sleepDevice('lock'); await sleep(dur(1.5)); const w = await b.wakeDevice();
      const shown = await b.waitTeam(team, 30000); wakes.push(shown !== null ? Date.now() - w : null);
      await sleep(dur(0.5, 5));
    }
    await b.answerQs(team, [3, 4], clickAt, { quickP: 0 }); await b.submit(team);
    const sent = await b.drained(30000);
    const [{ n }] = await q('select count(*)::int n from answers where session_id=$1 and team_id=$2 and judge_id=$3', [SID, team, b.id]);
    scenario('S11', 'Screen auto-locks 3 times while judging one team: every answer is stored', wakes.every((x) => x !== null) && sent !== null && n === 5, { teamBackAfterEachWakeMs: wakes, stored: n });
  });
  // S16 iPad dies with unsent answers, charged and reopened in the break
  role('C1', F.dieUnsent, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.3);
    await b.answerQs(team, [0, 1, 2], clickAt, { quickP: 0 }); await b.drained(30000);
    await b.goOffline();
    await b.answerQs(team, [3, 4], clickAt, { quickP: 0 });
    const waiting = await b.pending();
    await b.die(); const diedAt = Date.now();
    const br = breakAfter(r);
    const reviveAt = br ? START_AT[r] + ROUND_MS + dur(10) : Date.now() - t0 + dur(5);
    await until(reviveAt);
    const s = Date.now();
    await b.revive();
    const [cur] = await q('select current_team_id t from sessions where session_id=$1', [SID]);
    const back = await b.waitTeam(cur.t, 60000);
    const sent = await b.drained(60000);
    const [{ n }] = await q('select count(*)::int n from answers where session_id=$1 and team_id=$2 and judge_id=$3', [SID, team, b.id]);
    scenario('S16', 'iPad dies while offline with 2 unsent answers; charged and reopened later: no name needed, the 2 answers are sent',
      waiting === 2 && back !== null && sent !== null && n === 5 && (await b.page.locator('#judgeName').count()) === 0, { waitingAtDeath: waiting, deadMinutes: +((s - diedAt) / 60000).toFixed(1), backOnTeamMs: back !== null ? Date.now() - s : null, storedForThatTeam: n });
  });
  // S18 reload with no internet
  role('W2', F.offlineReload, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt); await sleep(ROUND_MS * 0.15);
    await b.answerQs(team, [0, 1], clickAt, { quickP: 0 }); await b.drained(30000);
    await b.goOffline();
    await b.answerQs(team, [2, 3], clickAt, { quickP: 0 });
    const waiting = await b.pending();
    const reload = await b.page.reload({ timeout: 20000 }).then(() => 'reloaded', (e) => e.message.split('\n')[0].slice(0, 60));
    await sleep(dur(1));
    await b.goOnline(); const s = Date.now();
    await b.page.goto(`${BASE}/judge/${SID}`, { waitUntil: 'load', timeout: 60000 });
    const back = await b.waitTeam(team, 60000);
    const sent = await b.drained(60000);
    await b.answerQs(team, [4], clickAt, { quickP: 0 }); await b.submit(team);
    scenario('S18', 'Page reloaded with no internet while 2 answers wait; link reopened online: back in, the answers are sent',
      waiting === 2 && back !== null && sent !== null, { waitingBeforeReload: waiting, reloadWhileOffline: reload, backOnTeamMs: back !== null ? Date.now() - s : null, sentMs: sent !== null ? Date.now() - s : null });
  });
  // S19 offline when the host ends (last round)
  role('W3', T, async (b, r, team, clickAt) => {
    await b.waitTeam(team); b.recordDelivery(r, clickAt);
    const plan = ROUND_PLAN.get(team);
    await until((plan.burstAt ?? clickAt + ROUND_MS * 0.2) - t0);
    await b.answerQs(team, [0, 1, 2], clickAt, { burst: true }); await b.drained(30000);
    await b.goOffline(); b.offlineAtEnd = true;
    await b.answerQs(team, [3, 4], clickAt, { quickP: 0 });
    b.waitingAtEnd = await b.pending();
  });
}

// ================================================================ BREAKS ====

async function doBreak(br, r, team) {
  log(`BREAK ${br.n}: ${br.name} (${(br.ms / 60000).toFixed(1)} min) after team ${r}`);
  progress(`break ${br.n} ${br.name} after team ${r}`);
  const breakStart = Date.now();
  const resumeAt = START_AT[r + 1];
  // simulated judges close laptops
  const sleepers = sims.filter((s) => s.connected && !s.asleep && Math.random() < 0.4);
  M.sim.breakSleepers += sleepers.length;
  for (const s of sleepers) bg(`sim-break-${s.label}`, () => s.sleepFor(Math.max(10000, resumeAt - (Date.now() - t0) + Math.random() * dur(3) - 30000)));

  if (br.n === 1) {
    // S20 iPad frozen the whole coffee break, woken after the next team started (no Wi-Fi drop)
    const c2 = byLabel('C2');
    while (c2.busy) await sleep(500);
    c2.busy = true;
    bg('S20', async () => {
      try {
        await c2.sleepDevice('freeze');
        await nextClick(r);
        await until(resumeAt + dur(0.5));
        const w = await c2.wakeDevice();
        const nt = TEAMS[r];
        const shown = await c2.waitTeam(nt, 60000);
        const ms = shown !== null ? Date.now() - w : null;
        scenario('S20', `iPad frozen through the whole ${br.name} (${(br.ms / 60000).toFixed(0)} min), woken after the next team started: shows the new team`, ms !== null && ms < 20000,
          { asleepMinutes: +((w - c2.sleptAt) / 60000).toFixed(1), newTeamShownAfterWakeMs: ms, visibilityEvents: await c2.visLog(), note: 'socket left half-open, network stays up, no Wi-Fi drop' });
        const p = ROUND_PLAN.get(nt);
        await c2.normal(nt, p.clickAt, r + 1, { noDelivery: true });
      } finally { c2.busy = false; }
    });
  }
  if (br.n === 2) {
    // S21 battery dies during lunch, judge back 15 min after lunch ends
    const w5 = byLabel('W5');
    while (w5.busy) await sleep(500);
    w5.busy = true;
    bg('S21', async () => {
      try {
        await sleep(dur(5)); const idBefore = w5.id; await w5.die(); const diedAt = Date.now();
        await until(resumeAt + dur(15));
        const s = Date.now(); await w5.revive();
        const [cur] = await q('select current_team_id t from sessions where session_id=$1', [SID]);
        const back = await w5.waitTeam(cur.t, 60000);
        const idAfter = await w5.judgeId();
        scenario('S21', 'iPad battery dies during lunch; judge comes back 15 min after lunch: no name typed, same judge, current team shown',
          back !== null && idAfter === idBefore && (await w5.page.locator('#judgeName').count()) === 0, { deadMinutes: +((s - diedAt) / 60000).toFixed(1), sameJudgeRecord: idAfter === idBefore, currentTeamShownMs: back !== null ? Date.now() - s : null, team: cur.t });
        const p = ROUND_PLAN.get(cur.t);
        if (p) await w5.normal(cur.t, p.clickAt, p.r, { noDelivery: true, startAt: Date.now() + 5000 });
      } finally { w5.busy = false; }
    });
    // S22 iPad asleep through lunch, woken 5 min into the next round (screen lock, Wi-Fi rejoins)
    const c1 = byLabel('C1');
    while (c1.busy) await sleep(500);
    c1.busy = true;
    bg('S22', async () => {
      try {
        await sleep(dur(1)); await c1.sleepDevice('lock');
        await nextClick(r); await until(resumeAt + dur(5));
        const w = await c1.wakeDevice();
        const nt = TEAMS[r];
        const shown = await c1.waitTeam(nt, 60000);
        scenario('S22', `iPad asleep through ${br.name}, woken 5 min after the next team started: shows the new team, judging works`, shown !== null && Date.now() - w < 20000,
          { asleepMinutes: +((w - c1.sleptAt) / 60000).toFixed(1), newTeamShownAfterWakeMs: shown !== null ? Date.now() - w : null, visibilityEvents: await c1.visLog() });
        const p = ROUND_PLAN.get(nt);
        await c1.normal(nt, p.clickAt, r + 1, { noDelivery: true, startAt: Date.now() + 3000 });
      } finally { c1.busy = false; }
    });
    // S23 host laptop asleep for most of lunch (longer than the 1 h login token)
    bg('S23', async () => {
      await sleep(dur(2)); await host.sleepDevice(); host.sleepPromise = until(resumeAt - dur(3)).then(async () => {
        const r0 = M.host.tokenRefreshes; const e0 = M.host.http401.length;
        await host.wakeDevice(); host.wokeAt = Date.now();
        await sleep(dur(1, 15));
        host.wakeInfo = { asleepMinutes: +((host.wokeAt - host.sleptAt) / 60000).toFixed(1), tokenRefreshesAfterWake: M.host.tokenRefreshes - r0, http401AfterWake: M.host.http401.length - e0, chip: (await host.sample()).chip };
      });
      await host.sleepPromise;
    });
    // simulated judge asleep 90 min across lunch
    const s22 = sims[sims.length - 1];
    if (s22 && !s22.asleep) bg('sim-long-sleep-2', () => s22.sleepFor(Math.max(30000, resumeAt - (Date.now() - t0) + dur(20))));
  }
  if (br.n === 4) progress(`break 4, C1 to be revived in it`);
  await until(resumeAt - 5000);
  return Date.now() - breakStart;
}

// ================================================================== MAIN ====

async function completion(team) {
  const rows = await q('select judge_id, count(*)::int n from answers where session_id=$1 and team_id=$2 group by 1', [SID, team]);
  const m = new Map(rows.map((x) => [x.judge_id, x.n]));
  const all = [...sims.map((s) => [s.id, s.label]), ...bjs.map((b) => [b.id, b.label])];
  return { complete: all.filter(([id]) => (m.get(id) || 0) >= QIDS.length).length, partial: all.filter(([id]) => m.get(id) && m.get(id) < QIDS.length).map(([, l]) => l), none: all.filter(([id]) => !m.get(id)).map(([, l]) => l) };
}

async function main() {
  console.log('='.repeat(90));
  console.log(`MARATHON ${TAG} | session ${SID} | ${CFG.judges} judges (${CFG.webkitJudges} WebKit iPads, ${CFG.sleepJudges} Chromium iPads, ${CFG.simJudges} simulated) x ${T} teams | ${CFG.hours} h`);
  console.log(`site ${BASE} | database ${REF} (PRODUCTION) | round ${(ROUND_MS / 60000).toFixed(2)} min | breaks ${BREAKS.map((b) => `${b.after}:${(b.ms / 60000).toFixed(1)}m`).join(' ')}`);
  console.log(`faults ${JSON.stringify(F)}`);
  console.log('='.repeat(90));
  await dbConnect();
  M.run.powerAtStart = power();
  M.run.fingerprintBefore = await fingerprint();

  const session = await adminSession();
  const admin = makeClient();
  await admin.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
  const questions = await setup(admin, session.user.id);
  QIDS = questions.map((qn) => qn.id);
  const sq = await q('select question_id, max_points::float8 mp from session_questions where session_id=$1', [SID]);
  const maxPoints = new Map(sq.map((r) => [r.question_id, r.mp]));
  check('P1', `Admin creates the bank and a session of ${T} teams in ${CFG.tracks} tracks`, QIDS.map((id) => maxPoints.get(id)).join(',') === CRITERIA.map((c) => c.weight).join(','), { pointsPerCriterion: QIDS.map((id) => maxPoints.get(id)), judgeLink: `${BASE}/judge/${SID}` });

  const wk = await engine('webkit'); const cr = await engine('chromium');
  M.run.browsers = { webkit: `WebKit ${wk.version()}`, chromium: `Chromium ${cr.version()}` };
  host = new HostPage(session);
  await host.open();
  check('P2', 'Host control page opens on the live site, signed in', true, `${BASE}/host/${SID}/control`);

  defineRoles();
  for (let i = 1; i <= CFG.webkitJudges; i++) bjs.push(new BrowserJudge(i, 'webkit', `W${i}`, `محكم آيباد ${i}`));
  for (let i = 1; i <= CFG.sleepJudges; i++) bjs.push(new BrowserJudge(i, 'chromium', `C${i}`, `محكم آيباد كروم ${i}`));
  sims = Array.from({ length: CFG.simJudges }, (_, i) => new SimJudge(i + 1));
  // judges arrive over the lead-in
  const arrivals = [];
  for (const b of bjs) { await b.context(); await b.open(); await b.join(); }
  for (const s of sims) arrivals.push((async () => { await sleep(Math.random() * LEAD_MS * 0.6); await s.join(); s.choices = questions.map((qn) => qn.choices); s.subscribe(); })().catch((e) => recordError(`${s.label}:join`, e)));
  await Promise.all(arrivals);
  const telemetryTimer = setInterval(() => { telemetry().catch((e) => recordError('telemetry', e)); }, CFG.hours >= 3 ? 60000 : 15000);
  const saveTimer = setInterval(save, 60000);
  await until(START_AT[1] - 8000);
  const waitingB = await Promise.all(bjs.map(async (b) => (await b.page.getByText('في انتظار بدء التحكيم').count()) > 0));
  const lastJoinAt = Date.now();
  const hostCountMs = await waitFor(async () => (await host.teamText()).startsWith(String(CFG.judges)), 30000, 250);
  const hostWait = await host.teamText();
  check('P3', 'All 30 judges joined and wait before the start', waitingB.every(Boolean) && sims.every((s) => s.id && s.initialTeam === null) && hostWait.startsWith(String(CFG.judges)),
    { browserWaiting: `${waitingB.filter(Boolean).length}/${bjs.length}`, simulated: sims.filter((s) => s.id).length, hostShows: hostWait, hostCountUpToDateAfterMs: hostCountMs, pageLoadMs: stats(M.browser.pageLoadMs), joinMs: stats(M.browser.joinMs) });

  // ------------------------------------------------------------- rounds ----
  for (let r = 1; r <= T; r++) {
    const team = TEAMS[r - 1]; host.round = r;
    await until(START_AT[r]);
    if (ABORT) { M.run.aborted = { reason: ABORT, beforeTeam: r }; log(`stopping before team ${r}: ${ABORT}`); break; }
    if (host.sleepPromise) { await host.sleepPromise; host.sleepPromise = null; }
    await host.ensure().catch((e) => recordError('host:ensure', e));
    const round = { round: r, team, track: trackOf(r - 1), at: clock(), events: [] };
    M.rounds.push(round);
    progress(`team ${r}/${T}`);

    if (r === F.hostReload && r > 1) {
      const s = Date.now();
      await host.page.reload({ waitUntil: 'load' });
      const back = await host.waitShows(TEAMS[r - 2], 30000);
      await host.nextBtn().waitFor({ timeout: 20000 }).catch(() => {});
      const counter = await host.page.locator('.card-title span', { hasText: 'الفريق الحالي' }).first().textContent().catch(() => '');
      scenario('S05', 'Host reloads the control page mid-event: reopens on the current team and continues', back !== null && counter.includes(`(${r - 1}/${T})`), { reopenedOn: await host.teamText(), counter: counter.trim(), ms: Date.now() - s });
    }
    let hostOffline = null;
    if (r === F.hostOffline && r > 1) {
      await host.goOffline();
      const d0 = M.host.dialogs.length;
      await host.nextBtn().click({ timeout: 10000 }).catch(() => {});
      await sleep(5000);
      const [{ cur }] = await q('select current_team_id cur from sessions where session_id=$1', [SID]);
      hostOffline = { dbStillOnPrevious: cur === TEAMS[r - 2], alert: M.host.dialogs.slice(d0).find((d) => d.type === 'alert')?.message || null };
      await host.goOnline(); await sleep(4000);
    }
    if (r === F.slowFrom) { SLOW_ACTIVE = true; for (const b of bjs) b.slowMs = 1200; log('  slow Wi-Fi ON for every iPad (0.7-1.7 s per request)'); round.events.push('slow Wi-Fi on'); }
    const burst = r === F.burst1 || r === F.burst2;

    // ---- the click ----
    const clickAt = Date.now();
    ROUND_PLAN.set(team, { r, clickAt, burstAt: burst ? clickAt + Math.min(ROUND_MS * 0.3, 120000) : null, slow: SLOW_ACTIVE });
    const adv = await host.advance(r, team);
    (CLICK_WAITERS[r] || []).forEach((f) => f()); delete CLICK_WAITERS[r];
    round.hostMs = adv.ms; round.hostAttempts = adv.attempts;
    if (hostOffline) scenario('S12', 'Host offline at «التالي»: error shown, nothing changes; works once back online', hostOffline.dbStillOnPrevious && Boolean(hostOffline.alert) && adv.ms !== null, { ...hostOffline, worksAfterReconnect: adv });
    if (r === BREAKS[1].after + 1 && host.wakeInfo) {
      scenario('S23', `Host laptop asleep ${host.wakeInfo.asleepMinutes} min over lunch (past the 1 h login token): «التالي» works after waking`, adv.ms !== null && adv.attempts === 1,
        { ...host.wakeInfo, clickWorkedFirstTime: adv.attempts === 1, http401Total: M.host.http401.length });
    }
    if (r === 1) {
      const second = await admin.from('sessions').update({ current_team_index: 0, current_team_id: TEAMS[0] }).eq('session_id', SID).is('current_team_id', null).select('session_id');
      check('S00', 'Start guard in the database: a second start does not send judges back to team 1', !second.error && second.data?.length === 0, { rowsChanged: second.data?.length ?? null });
    }

    // ---- everyone judges ----
    for (const b of bjs) judgeRound(b, r, team, clickAt);

    // ---- in-round faults ----
    if (r === F.venueOutage) bg('S07', async () => {
      await sleep(ROUND_MS * 0.3);
      const affected = bjs.filter((b) => !b.dead && !b.asleep);
      log(`  VENUE WI-FI DOWN: ${affected.length} iPads, the host and ${sims.length} simulated judges offline for ${(dur(3) / 60000).toFixed(1)} min`);
      VENUE_OUTAGE = true;
      await Promise.all([...affected.map((b) => b.goOffline()), host.goOffline()]);
      sims.forEach((s) => s.netOff());
      await sleep(dur(3));
      const queuedB = (await Promise.all(affected.map((b) => b.pending()))).reduce((a, n) => a + Math.max(0, n), 0);
      const queuedS = sims.reduce((n, s) => n + s.queue.length, 0);
      VENUE_OUTAGE = false;
      await Promise.all([...affected.map((b) => b.goOnline()), host.goOnline()]);
      const s = Date.now();
      await Promise.all(sims.map((x) => x.netOn().catch((e) => recordError(`${x.label}:netOn`, e))));
      const drained = await waitFor(async () => (await Promise.all(affected.map((b) => b.pending()))).every((n) => n === 0) && sims.every((x) => x.queue.length === 0), 120000, 500);
      const hostBack = await waitFor(async () => (await host.teamText()) === team, 30000, 300);
      scenario('S07', 'Venue Wi-Fi down for 3 min (every iPad, the host, all judges): answers queue everywhere and all arrive when it is back',
        drained !== null && hostBack !== null, { answersWaitingOnIpads: queuedB, answersWaitingOnSimulated: queuedS, allSentWithinMs: drained !== null ? Date.now() - s : null, hostScreenOk: hostBack !== null });
    });
    if (r === F.simSleep && sims.length > 1) { const s = sims[sims.length - 2]; bg('sim-long-sleep-1', async () => { await sleep(ROUND_MS * 0.2); await s.sleepFor(dur(40)); }); }
    if (r === F.rtOutage) bg('S13', async () => {
      await until(START_AT[r] + ROUND_MS - dur(1));
      log('  REALTIME BLOCKED on every iPad (HTTP still works) across the next team change');
      const affected = bjs.filter((b) => !b.dead && !b.asleep);
      await Promise.all(affected.map((b) => b.blockRealtime(true)));
      sims.forEach((s) => { s.rtBlockedUntil = Date.now() + dur(2); try { s.sb.realtime.disconnect(); } catch { /* gone */ } });
      await nextClick(r);
      const nt = TEAMS[r]; const p = ROUND_PLAN.get(nt);
      const seen = await Promise.all(affected.map(async (b) => { const ms = await b.waitTeam(nt, 60000); return ms !== null ? Date.now() - p.clickAt : null; }));
      await until(START_AT[r + 1] + dur(1));
      await Promise.all(affected.map((b) => b.blockRealtime(false)));
      scenario('S13', 'Realtime blocked (HTTP works) across a team change: every iPad still shows the new team via the 4 s check',
        seen.every((x) => x !== null && x < 15000), { teamShownAfterClickMs: Object.fromEntries(affected.map((b, i) => [b.label, seen[i]])) });
    });
    if (r === F.hostReloadSleep) bg('S17', async () => {
      await sleep(ROUND_MS * 0.3);
      await host.sleepDevice(); await sleep(dur(5)); await host.wakeDevice();
      await sleep(3000);
      const s = Date.now(); await host.page.reload({ waitUntil: 'load' });
      const back = await host.waitShows(team, 30000);
      scenario('S17', 'Host laptop sleeps 5 min mid-round, then the page is reloaded: back on the same team', back !== null, { reopenedOn: await host.teamText(), ms: Date.now() - s });
    });

    // ---- simulated judges' random trouble ----
    if (!burst && r !== F.venueOutage) for (const s of sims) {
      if (!s.connected || s.asleep) continue;
      const x = Math.random();
      if (x < 0.05) setTimeout(() => s.killSocket(), Math.random() * ROUND_MS * 0.5);
      else if (x < 0.08) setTimeout(() => s.reload().catch((e) => recordError(`${s.label}:reload`, e)), Math.random() * ROUND_MS * 0.5);
      else if (x < 0.16) { M.sim.shortOffline++; setTimeout(() => { s.netDown = true; setTimeout(() => { s.netDown = false; s.flush(); }, Math.min(ROUND_MS * 0.4, 20000 + Math.random() * 70000)); }, Math.random() * ROUND_MS * 0.4); }
    }

    // ---- end of the round ----
    await until(START_AT[r] + ROUND_MS - 4000);
    if (r === F.slowTo) { SLOW_ACTIVE = false; for (const b of bjs) b.slowMs = 0; log('  slow Wi-Fi OFF'); round.events.push('slow Wi-Fi off'); }
    try { round.completion = await completion(team); } catch (e) { recordError('completion', e); }
    round.badge = await host.badge();
    const simSeen = sims.filter((s) => s.seen.has(team)).length;
    round.simSaw = `${simSeen}/${sims.length}`;
    log(`team ${String(r).padStart(2)}/${T} ${team} [${trackOf(r - 1)}] host ${adv.ms ?? 'FAILED'} ms${adv.attempts > 1 ? ` (${adv.attempts} clicks)` : ''}, complete ${round.completion?.complete}/${CFG.judges}${round.completion?.partial.length ? `, partial ${round.completion.partial}` : ''}${round.completion?.none.length ? `, none ${round.completion.none}` : ''}, badge "${round.badge}"`);
    save();
    const br = breakAfter(r);
    if (br) round.breakMs = await doBreak(br, r, team);
  }

  // ---------------------------------------------------------------- end ----
  if (!ABORT) await until(START_AT[T] + ROUND_MS);
  else {
    if (host.asleep) await host.wakeDevice().catch(() => {});
    for (const b of bjs) if (b.asleep) await b.wakeDevice().catch(() => {});
    for (const s of sims) if (s.asleep) { s.asleep = false; s.abort = false; await s.rejoin().catch(() => {}); }
  }
  await waitFor(async () => { for (const s of sims) await s.flush(); return sims.every((s) => s.queue.length === 0); }, 120000, 2000);
  const others = bjs.filter((b) => !b.offlineAtEnd && !b.dead && !b.asleep);
  await waitFor(async () => (await Promise.all(others.map((b) => b.pending()))).every((n) => n === 0), 120000, 1000);
  await waitFor(async () => !bjs.some((b) => b.busy && !b.offlineAtEnd), 300000, 2000);
  const d0 = M.host.dialogs.length; const endAt = Date.now();
  await host.page.locator('.btn-group button.btn-danger', { hasText: 'إنهاء' }).click({ timeout: 15000 });
  const onResults = await waitFor(async () => host.page.url().includes('/results'), 120000, 300);
  SESSION_ENDED = true;
  const endDialogs = M.host.dialogs.slice(d0).map((d) => `${d.type}: ${d.message.replace(/\s+/g, ' ')}`);
  const atFinish = await q(`select a.team_id, a.question_id, a.judge_id, c.weight::float8 cw from answers a join question_choices c on c.id = a.choice_id where a.session_id=$1`, [SID]);
  const snapshot = await q('select team_id, track, total_points::float8 total, overall_rank::int o, track_rank::int tr, answer_count::int ac, judge_count::int jc from session_results where session_id=$1', [SID]);
  const endedB = await waitFor(async () => (await Promise.all(others.map((b) => b.ended()))).every(Boolean), 60000, 500);
  const endedS = await waitFor(async () => sims.filter((s) => !s.asleep).every((s) => s.ended), 60000, 500);
  check('P5', 'Host ends the session: results saved, host lands on results, every online judge sees the end screen',
    onResults !== null && endedB !== null && endedS !== null && endDialogs.some((d) => d.includes(`${T} فريق`)), { hostDialogs: endDialogs, toResultsMs: onResults !== null ? Date.now() - endAt : null, browserJudgesEndedWithinMs: endedB, simulatedEndedWithinMs: endedS });
  await host.page.waitForLoadState('networkidle').catch(() => {});
  await sleep(3000);
  await host.page.screenshot({ path: `${OUT}/results-page.png`, fullPage: true }).catch(() => {});
  const resultsText = await host.page.locator('body').innerText().catch(() => '');
  writeFileSync(`${OUT}/results-page.txt`, resultsText);

  // S19: the judge who was offline at the end comes back
  const w3 = byLabel('W3');
  if (w3?.offlineAtEnd) {
    await sleep(dur(1));
    await w3.goOnline(); const s = Date.now();
    const sent = await w3.drained(90000);
    const endScreen = await waitFor(() => w3.ended(), 60000, 500);
    const lastTeam = TEAMS[T - 1];
    const [live] = await q('select total_points::float8 t, answer_count::int n from session_leaderboard($1) where team_id=$2', [SID, lastTeam]);
    const [snap] = await q('select total_points::float8 t, answer_count::int n from session_results where session_id=$1 and team_id=$2', [SID, lastTeam]);
    scenario('S19', 'A judge is offline when the host presses «إنهاء»: the answers arrive afterwards; the saved results snapshot does not include them, the live results page does',
      sent !== null && endScreen !== null, { waitingAtEnd: w3.waitingAtEnd, sentAfterReturnMs: sent !== null ? Date.now() - s : null, endScreenShown: endScreen !== null, lastTeamSavedSnapshot: snap, lastTeamLiveLeaderboard: live });
  }

  await integrity({ maxPoints, atFinish, snapshot, resultsText });
  clearInterval(telemetryTimer); clearInterval(saveTimer);
  await telemetry().catch(() => {});
  longRunChecks();
}

// ============================================================ INTEGRITY =====

async function integrity({ maxPoints, atFinish, snapshot, resultsText }) {
  const add = (id, title, ok, details) => { M.integrity.push({ id, title, status: ok ? 'PASS' : 'FAIL', details }); check(id, title, ok, details); };
  const rows = await q(`select a.team_id, a.question_id, a.judge_id, a.answer, a.points::float8 points, c.weight::float8 cw from answers a left join question_choices c on c.id = a.choice_id where a.session_id=$1`, [SID]);
  const keys = new Set(rows.map((r) => `${r.judge_id}|${r.team_id}|${r.question_id}`));
  add('I01', 'No duplicate answers', keys.size === rows.length, `${rows.length} rows, ${keys.size} distinct judge/team/question`);
  const byKey = new Map(rows.map((r) => [`${r.judge_id}|${r.team_id}|${r.question_id}`, r]));
  const missing = []; const wrong = [];
  for (const [k, v] of LEDGER) { const r = byKey.get(k); if (!r) missing.push({ k, ...v }); else if (r.answer !== v.text) wrong.push({ k, ...v, stored: r.answer }); }
  const phantom = rows.filter((r) => !LEDGER.has(`${r.judge_id}|${r.team_id}|${r.question_id}`));
  const desc = (x) => `${x.judge} ${x.k.split('|')[1]} q${QIDS.indexOf(x.k.split('|')[2]) + 1}: chose ${x.text}${x.stored ? `, stored ${x.stored}` : ''}${x.slow ? ' [slow Wi-Fi]' : ''}${x.quick ? ' [quick change]' : ''}${x.outage ? ' [outage]' : ''}`;
  add('I02', 'Every answer a judge made is stored (nothing lost), and nothing that no judge made', missing.length === 0 && phantom.length === 0, { judgeChoices: LEDGER.size, stored: rows.length, missing: missing.length, notMadeByAnyJudge: phantom.length, samples: missing.slice(0, 8).map(desc) });
  add('I03', 'Stored answer = the last choice the judge made', wrong.length === 0, { checked: LEDGER.size - missing.length, different: wrong.length, onSlowWifi: wrong.filter((w) => w.slow).length, afterQuickChange: wrong.filter((w) => w.quick).length, samples: wrong.slice(0, 12).map(desc) });
  M.run.lostAnswers = { missing: missing.map(desc), wrong: wrong.map(desc) };
  const badPts = rows.filter((r) => Math.abs(r.points - (maxPoints.get(r.question_id) * r.cw) / 5) > 1e-4);
  add('I04', 'Server-side points of every answer are correct', badPts.length === 0, `${rows.length} answers, ${badPts.length} wrong`);

  const scoreOf = (list) => {
    const per = new Map();
    for (const r of list) { const k = `${r.team_id}|${r.question_id}`; const v = per.get(k) || { s: 0, n: 0 }; v.s += (maxPoints.get(r.question_id) * r.cw) / 5; v.n++; per.set(k, v); }
    const sc = new Map(TEAMS.map((t) => [t, 0])); const judges = new Map(TEAMS.map((t) => [t, new Set()]));
    for (const [k, v] of per) { const t = k.split('|')[0]; sc.set(t, sc.get(t) + v.s / v.n); }
    for (const r of list) judges.get(r.team_id)?.add(r.judge_id);
    return { sc, judges };
  };
  const now = scoreOf(rows);
  const lb = await q('select team_id, total_points::float8 total, judge_count::int jc from session_leaderboard($1)', [SID]);
  const lbBad = lb.filter((r) => Math.abs(r.total - Math.round(now.sc.get(r.team_id) * 100) / 100) > 0.0051 || r.jc !== now.judges.get(r.team_id).size);
  add('I05', 'Leaderboard = scores recomputed independently from the stored answers (incl. judge counts)', lbBad.length === 0 && lb.length === T, { teams: lb.length, differ: lbBad.length, judgesPerTeam: stats(lb.map((r) => r.jc)) });
  add('I06', 'Scores are out of 100', Math.max(...lb.map((r) => r.total)) <= 100, `best ${Math.max(...lb.map((r) => r.total)).toFixed(2)}`);

  const fin = scoreOf(atFinish);
  const rank = (list) => { const m = new Map(); list.sort((a, b) => b.s - a.s); list.forEach((x, i) => m.set(x.t, i > 0 && Math.abs(list[i - 1].s - x.s) < 0.005 ? m.get(list[i - 1].t) : i + 1)); return m; };
  const stored = new Map(snapshot.map((r) => [r.team_id, r.total]));
  const ov = rank(TEAMS.map((t) => ({ t, s: stored.get(t) ?? -1 })));
  const trk = new Map(); for (const tr of TRACKS) for (const [t, v] of rank(TEAMS.filter((t, i) => trackOf(i) === tr).map((t) => ({ t, s: stored.get(t) ?? -1 })))) trk.set(t, v);
  const resBad = snapshot.filter((r) => r.o !== ov.get(r.team_id) || r.tr !== trk.get(r.team_id) || Math.abs(r.total - Math.round(fin.sc.get(r.team_id) * 100) / 100) > 0.0051 || r.track !== trackOf(TEAMS.indexOf(r.team_id)));
  add('I07', 'Saved final results (at «إنهاء»): one row per team, correct total, track, overall and track rank', snapshot.length === T && resBad.length === 0, { rows: `${snapshot.length}/${T}`, wrong: resBad.length });
  const podium = TRACKS.map((tr) => ({ track: tr, top3: snapshot.filter((r) => r.track === tr && r.tr <= 3).sort((a, b) => a.tr - b.tr).map((r) => `${r.tr}. ${r.team_id} (${r.total})`) }));
  add('I08', 'Every track has a top 3', podium.every((p) => p.top3.length >= Math.min(3, TEAMS.filter((t, i) => trackOf(i) === p.track).length)), podium.map((p) => `${p.track}: ${p.top3.join(', ')}`).join(' | '));
  M.run.podium = podium;
  M.run.overallTop5 = [...snapshot].sort((a, b) => a.o - b.o).slice(0, 5).map((r) => `${r.o}. ${r.team_id} — ${r.track} — ${r.total}`);
  const winners = podium.map((p) => p.top3[0]?.split(' ').slice(1, 3).join(' ')).filter(Boolean);
  add('I09', 'Results page shows every track and its winner', TRACKS.every((tr) => resultsText.includes(tr)) && winners.every((w) => resultsText.includes(w)), { tracksShown: TRACKS.filter((tr) => resultsText.includes(tr)).length, winners });
  const [{ n: jn }] = await q('select count(*)::int n from judges where session_id=$1', [SID]);
  add('I10', 'Exactly one judge record per judge (reloads, dead iPads, the spare iPad made no duplicates)', jn === CFG.judges, `${jn}/${CFG.judges}`);
  const [{ status }] = await q('select status from sessions where session_id=$1', [SID]);
  add('I11', 'Session marked completed', status === 'completed', status);
  const pend = await Promise.all(bjs.filter((b) => !b.dead).map(async (b) => `${b.label}:${await b.pending()}`));
  add('I12', 'No answers left waiting on any iPad or simulated judge', pend.every((p) => p.endsWith(':0')) && sims.every((s) => s.queue.length === 0), { ipads: pend.join(' '), simulated: sims.filter((s) => s.queue.length).map((s) => `${s.label}:${s.queue.length}`).join(' ') || 'all empty' });
}

function longRunChecks() {
  const tel = M.telemetry;
  const hourOf = (m) => Math.floor(m / 60);
  // memory
  const heap = {};
  for (const row of tel) for (const p of row.pages || []) if (p.heapMB) (heap[p.label] ||= []).push({ min: row.min, mb: p.heapMB, listeners: p.listeners, nodes: p.nodes });
  const mem = Object.fromEntries(Object.entries(heap).map(([l, a]) => { const first = a.slice(0, Math.max(1, Math.floor(a.length * 0.1))); const last = a.slice(-Math.max(1, Math.floor(a.length * 0.1))); const avg = (x, k) => +(x.reduce((s, v) => s + v[k], 0) / x.length).toFixed(1); return [l, { startMB: avg(first, 'mb'), endMB: avg(last, 'mb'), maxMB: Math.max(...a.map((x) => x.mb)), listenersStart: avg(first, 'listeners'), listenersEnd: avg(last, 'listeners'), nodesStart: avg(first, 'nodes'), nodesEnd: avg(last, 'nodes') }]; }));
  const leak = Object.values(mem).some((m) => m.endMB > Math.max(m.startMB * 2, m.startMB + 30) || m.listenersEnd > m.listenersStart * 2 + 50);
  check('L1', 'Memory stays flat over the day (host and Chromium iPads: JS heap, listeners, DOM nodes)', !leak, mem);
  // connection chip
  const chips = {};
  for (const row of tel) for (const p of row.pages || []) { if (!p.chip || p.offline) continue; (chips[p.label] ||= { samples: 0, connected: 0 }); chips[p.label].samples++; if (p.chip.includes('متصل') && !p.chip.includes('غير')) chips[p.label].connected++; }
  const chipPct = Object.fromEntries(Object.entries(chips).map(([l, v]) => [l, `${((100 * v.connected) / v.samples).toFixed(1)}% of ${v.samples}`]));
  check('L2', 'Pages show "متصل" (connected) whenever their network is up', Object.values(chips).every((v) => v.connected / v.samples > 0.95), chipPct);
  const dbT = tel.filter((x) => x.db).map((x) => x.db.total);
  check('L3', 'Database connections stay far below the limit of 60 all day', Math.max(...dbT) < 50, { min: Math.min(...dbT), max: Math.max(...dbT), postgrestMax: Math.max(...tel.filter((x) => x.db).map((x) => x.db.postgrest)), realtimeMax: Math.max(...tel.filter((x) => x.db).map((x) => x.db.realtime)) });
  const byHour = {};
  for (const row of tel) if (row.restMs != null) (byHour[hourOf(row.min)] ||= []).push(row.restMs);
  const restHours = Object.fromEntries(Object.entries(byHour).map(([h, a]) => [`h${h}`, `${pct(a, 0.5)}/${pct(a, 0.95)}`]));
  check('L4', 'API speed stays the same from the first hour to the last (p50/p95 ms per hour)', Object.values(byHour).every((a) => pct(a, 0.95) < 1500), restHours);
  check('L5', 'Host login stays valid all day (token refreshed, no 401 errors)', M.host.http401.length === 0 && (CFG.hours < 1.5 || M.host.tokenRefreshes >= Math.floor(CFG.hours) - 1), { tokenRefreshes: M.host.tokenRefreshes, http401: M.host.http401.length, samples: M.host.http401.slice(0, 5) });
  const tc = M.browser.deliverySamples.filter((s) => !s.tag).map((s) => s.ms);
  const tagged = {}; for (const s of M.browser.deliverySamples.filter((x) => x.tag)) (tagged[s.tag] ||= []).push(s.ms);
  check('L6', 'Team changes reach the iPads quickly all day (normal conditions; deliberate faults listed apart)', pct(tc, 0.95) < 2000, { browser: stats(tc), duringFaults: Object.fromEntries(Object.entries(tagged).map(([k, v]) => [k, stats(v)])), slowOver3s: M.browser.deliverySamples.filter((s) => s.ms > 3000), simulatedFirstPath: M.sim.firstPath, simulated: { broadcast: stats(M.sim.delivery.broadcast), dbEvent: stats(M.sim.delivery.dbEvent), poll: stats(M.sim.delivery.poll) } });
  check('L7', 'No page crashes, no browser crashes', M.browser.crashes.length === 0, M.browser.crashes);
}

// ============================================================= HTML REPORT ==
// A short, standalone HTML summary (no network, no dependencies) built from M.
function htmlReport() {
  const esc = (v) => String(v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const det = (d) => esc((typeof d === 'string' ? d : JSON.stringify(d)) ?? '').slice(0, 400);
  const badge = (s) => `<span class="b b-${s === 'PASS' ? 'ok' : s === 'FAIL' ? 'no' : 'info'}">${s}</span>`;
  const rows = (list) => list.map((c) => `<tr><td class="id">${esc(c.id)}</td><td>${badge(c.status)}</td><td>${esc(c.title)}</td><td class="d">${det(c.details)}</td></tr>`).join('');
  const table = (title, list) => !list.length ? '' : `<h2>${esc(title)} <small>(${list.filter((c) => c.status === 'PASS').length}/${list.length} pass)</small></h2>
    <table><thead><tr><th>ID</th><th>Status</th><th>Check</th><th>Detail</th></tr></thead><tbody>${rows(list)}</tbody></table>`;

  const tel = M.telemetry || [];
  const dbRows = tel.filter((t) => t.db);
  const totals = dbRows.map((t) => t.db.total);
  const pgs = dbRows.map((t) => t.db.postgrest);
  const rts = dbRows.map((t) => t.db.realtime);
  const rest = tel.filter((t) => typeof t.restMs === 'number').map((t) => t.restMs);
  const mm = (a) => (a.length ? `${Math.min(...a)} / ${Math.round(a.reduce((x, y) => x + y, 0) / a.length)} / ${Math.max(...a)}` : '—');
  const byHour = {};
  for (const t of tel) if (typeof t.restMs === 'number') (byHour[Math.floor(t.min / 60)] ||= []).push(t.restMs);
  const restPerHour = Object.entries(byHour).map(([h, a]) => `h${h}: ${pct(a, 0.5)}/${pct(a, 0.95)}`).join(' · ');
  const onBattery = tel.filter((t) => t.power && t.power.ac === false).length;
  const fpMatch = M.run.fingerprintAfter && JSON.stringify(M.run.fingerprintBefore) === JSON.stringify(M.run.fingerprintAfter);
  const lastAnswers = dbRows.length ? dbRows[dbRows.length - 1].answers : null;
  const s = M.summary || summary();
  const fail = s.checks.fail;
  const verdict = fail === 0 && !M.run.aborted;
  const fp = (o) => o ? Object.entries(o).map(([k, v]) => `${k} ${v}`).join(' · ') : '—';

  return `<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>مياهثون — load test report ${esc(M.run.tag)}</title><style>
:root{--ok:#15803d;--no:#b91c1c;--info:#64748b;--line:#e2e8f0;--ink:#0f172a;--mut:#64748b}
*{box-sizing:border-box}body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:var(--ink);margin:0;background:#f8fafc}
.wrap{max-width:1040px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:30px 0 10px;border-bottom:2px solid var(--line);padding-bottom:6px}
small{color:var(--mut);font-weight:400}.sub{color:var(--mut);margin:0 0 18px}
.verdict{padding:14px 18px;border-radius:10px;font-weight:700;font-size:16px;margin:14px 0}
.v-ok{background:#dcfce7;color:#14532d;border:1px solid #86efac}.v-no{background:#fee2e2;color:#7f1d1d;border:1px solid #fca5a5}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:14px 0}
.card{background:#fff;border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.card .k{color:var(--mut);font-size:12px}.card .val{font-size:18px;font-weight:700;margin-top:2px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden;font-size:13px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{background:#f1f5f9;font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:var(--mut)}
td.id{font-weight:700;white-space:nowrap}td.d{color:var(--mut);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.b{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:700;color:#fff}
.b-ok{background:var(--ok)}.b-no{background:var(--no)}.b-info{background:var(--info)}
.list{background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 16px}.list li{margin:3px 0}
.foot{color:var(--mut);font-size:12px;margin-top:30px;border-top:1px solid var(--line);padding-top:12px}
code{background:#f1f5f9;padding:1px 5px;border-radius:4px}
</style></head><body><div class="wrap">
<h1>مياهثون judge system — live load test</h1>
<p class="sub">${esc(M.run.base)} · database <code>${esc(M.run.supabaseRef)}</code> (production) · tag <code>${esc(M.run.tag)}</code> · started ${esc(M.run.startedAt)}</p>
<div class="verdict ${verdict ? 'v-ok' : 'v-no'}">${verdict ? '✓ PASSED' : (M.run.aborted ? '■ ENDED EARLY' : '✗ FAILURES')} — ${s.checks.pass} checks passed, ${fail} failed${M.run.aborted ? ` · aborted: ${esc(M.run.aborted.reason)} (before team ${M.run.aborted.beforeTeam})` : ''}${fail ? ` · failed: ${esc(s.checks.failed.join(', '))}` : ''}</div>

<div class="grid">
<div class="card"><div class="k">Judges × Teams</div><div class="val">${M.run.config.judges} × ${M.run.config.teams}</div><div class="k">${M.run.config.webkitJudges} WebKit iPads · ${M.run.config.sleepJudges} Chromium · ${M.run.config.simJudges} simulated</div></div>
<div class="card"><div class="k">Duration</div><div class="val">${s.hours} h</div><div class="k">planned ${M.run.plannedHours} h · round ${M.run.roundMinutes} min</div></div>
<div class="card"><div class="k">Answers stored (peak)</div><div class="val">${lastAnswers ?? '—'}</div><div class="k">judge choices ledgered ${s.answers?.judgeChoices ?? '—'}</div></div>
<div class="card"><div class="k">Real data unchanged</div><div class="val" style="color:${fpMatch ? 'var(--ok)' : 'var(--no)'}">${fpMatch ? 'YES' : 'CHECK'}</div><div class="k">fingerprint before = after</div></div>
</div>

<h2>Database &amp; connection health <small>(every minute, ${dbRows.length} samples)</small></h2>
<div class="grid">
<div class="card"><div class="k">DB connections (min/avg/max)</div><div class="val">${mm(totals)}</div><div class="k">limit 60 · ${Math.max(...totals, 0) < 50 ? 'well under' : 'WATCH'}</div></div>
<div class="card"><div class="k">PostgREST conns (min/avg/max)</div><div class="val">${mm(pgs)}</div></div>
<div class="card"><div class="k">Realtime conns (min/avg/max)</div><div class="val">${mm(rts)}</div></div>
<div class="card"><div class="k">REST latency ms (p50/p95/max)</div><div class="val">${rest.length ? `${pct(rest, 0.5)}/${pct(rest, 0.95)}/${Math.max(...rest)}` : '—'}</div><div class="k">per hour p50/p95: ${esc(restPerHour)}</div></div>
</div>
<div class="list"><ul>
<li><b>Before</b> (real data): ${esc(fp(M.run.fingerprintBefore))}</li>
<li><b>After</b> (real data): ${esc(fp(M.run.fingerprintAfter))}</li>
<li><b>Cleanup</b> (test rows deleted): ${esc(fp(M.run.cleanup))}</li>
<li>Samples taken while on battery (not AC): ${onBattery}${onBattery ? ' ⚠' : ''}</li>
</ul></div>

${table('Core checks', M.checks.filter((c) => /^(P\d|MAIN)/.test(c.id)))}
${table('Fault &amp; recovery scenarios', M.scenarios)}
${table('Data integrity (after the event)', M.integrity)}
${table('Long-run checks', M.checks.filter((c) => /^L\d/.test(c.id)))}

${M.run.podium ? `<h2>Results</h2><div class="list"><ul>
<li><b>Overall top 5:</b><ul>${(M.run.overallTop5 || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></li>
${M.run.podium.map((p) => `<li><b>${esc(p.track)}:</b> ${esc((p.top3 || []).join('  ·  ')) || '—'}</li>`).join('')}
</ul></div>` : ''}

<h2>Errors &amp; notes</h2>
<div class="list"><ul>
<li>Recorded errors (mostly expected during deliberate outages): ${M.errors.length}</li>
<li>Page/browser crashes: ${M.browser.crashes.length}</li>
<li>Host 401s (login expiry): ${M.host.http401.length} · token refreshes: ${M.host.tokenRefreshes}</li>
<li>Breaks: ${(M.run.breaks || []).map((b) => `${esc(b.name)} ${b.minutes}m after team ${b.afterTeam}`).join(' · ')}</li>
</ul></div>

<p class="foot">Generated ${new Date().toISOString()} · session <code>${esc(M.run.sessionId)}</code> · WebKit ${esc(M.run.browsers?.webkit || '')} / Chromium ${esc(M.run.browsers?.chromium || '')} · This test read and wrote only its own tagged data and removed it; the production fingerprint above shows real data was untouched.</p>
</div></body></html>`;
}

function summary() {
  return {
    finishedAt: new Date().toISOString(), hours: +((Date.now() - t0) / 3600000).toFixed(2),
    checks: { pass: M.checks.filter((c) => c.status === 'PASS').length, fail: M.checks.filter((c) => c.status === 'FAIL').length, failed: M.checks.filter((c) => c.status === 'FAIL').map((c) => c.id) },
    teamChange: { hostClickToHostMs: stats(M.host.clickToHostMs), hostClickToIpadMs: stats(M.browser.deliveryMs), simulatedFirstPath: M.sim.firstPath, hostRetries: M.host.retries },
    answers: { judgeChoices: LEDGER.size, simulatedWritten: M.sim.written, simulatedFailed: M.sim.failed, queuedOffline: M.sim.queuedOffline, replayed: M.sim.replayed, simulatedUpsertMs: stats(M.sim.answerMs), ipadUpsertMs: stats(M.browser.answerPostMs), quickChanges: M.browser.quickChanges, missingOnSubmit: M.browser.missingOnSubmit.length },
    host: { leaderboardRpcMs: stats(M.host.rpc.leaderboard), progressRpcMs: stats(M.host.rpc.progress), requests: M.host.requests, dialogs: M.host.dialogs.length, consoleErrorsOnline: M.host.consoleErrors.filter((c) => !c.offline).length, failedRequestsOnline: M.host.failedRequests.length, tokenRefreshes: M.host.tokenRefreshes, http401: M.host.http401.length },
    browser: { pageLoadMs: stats(M.browser.pageLoadMs), joinMs: stats(M.browser.joinMs), requests: M.browser.requests, failedRequestsOnline: M.browser.failedRequests.length, consoleErrorsOnline: M.browser.consoleErrors.filter((c) => !c.offline).length, pageErrors: M.browser.pageErrors.length, crashes: M.browser.crashes.length },
    simulated: { socketKills: M.sim.socketKills, socketRecoveredMs: stats(M.sim.socketRecoveredMs), reloads: M.sim.reloads, reconnects: M.sim.reconnects, shortOffline: M.sim.shortOffline, breakSleepers: M.sim.breakSleepers, requests: M.sim.requests },
    errors: M.errors.length,
  };
}

process.on('unhandledRejection', (e) => recordError('unhandledRejection', e));
process.on('uncaughtException', (e) => recordError('uncaughtException', e));
process.on('SIGINT', async () => { log('Interrupted'); M.summary = summary(); save(); SHUTTING_DOWN = true; try { M.run.cleanup = await cleanup(); log(`cleanup ${JSON.stringify(M.run.cleanup)}`); } catch (e) { log(`cleanup failed: node stress/cleanup.mjs ${TAG}`); } save(); try { writeFileSync(`${OUT}/report.html`, htmlReport()); } catch { /* ignore */ } process.exit(130); });
main()
  .catch((e) => { recordError('main', e); check('MAIN', 'Run finished', false, String(e?.stack || e?.message || JSON.stringify(e)).slice(0, 500)); })
  .finally(async () => {
    SHUTTING_DOWN = true;
    for (const s of sims) s.disconnect();
    await Promise.race([Promise.allSettled([...bgTasks]), sleep(5000)]);
    for (const b of Object.values(ENGINES)) await b.close().catch(() => {});
    if (!CFG.keep) {
      try {
        M.run.cleanup = await cleanup();
        M.run.fingerprintAfter = await fingerprint();
        check('P7', 'Test data removed; the real data in production is byte-for-byte unchanged', JSON.stringify(M.run.fingerprintAfter) === JSON.stringify(M.run.fingerprintBefore), { deleted: M.run.cleanup, realData: M.run.fingerprintAfter });
      } catch (e) { check('P7', 'Cleanup', false, String(e.message || e)); }
    } else check('P7', 'Test data kept (--keep)', 'INFO', `node stress/cleanup.mjs ${TAG}`);
    M.summary = summary();
    save();
    try { writeFileSync(`${OUT}/report.html`, htmlReport()); } catch (e) { console.error('html report failed', e.message); }
    progress(`finished: ${M.summary.checks.pass} pass, ${M.summary.checks.fail} fail`);
    console.log('\n' + '='.repeat(90) + '\nSUMMARY\n' + JSON.stringify(M.summary, null, 2));
    console.log(`\nReport: ${OUT}/report.json`);
    console.log(`HTML:   ${OUT}/report.html`);
    await db?.end().catch(() => {});
    process.exit(M.checks.some((c) => c.status === 'FAIL') ? 2 : 0);
  });

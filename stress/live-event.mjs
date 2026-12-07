/**
 * Live event rehearsal for مياهثون: 20 judges x 60 teams on the LIVE site.
 *
 * One session of 60 teams in 4 tracks, 5 weighted criteria, judged end to end
 * against the production database and the deployed site:
 *
 *   Host            the REAL control page (BASE/host/:id/control) in Chrome,
 *                   signed in as the admin with a one-time link made with the
 *                   service key (no password is typed). Every team change is a
 *                   click on «بدء التحكيم» / «التالي», the end is «إنهاء».
 *   Browser judges  REAL judge pages (BASE/judge/:id) in Chrome with an iPad
 *                   viewport: join by typing a name, tap the answer buttons.
 *   Other judges    protocol-level judges that make exactly the calls
 *                   src/pages/JudgePage.tsx makes (same channels, 4 s fallback
 *                   check, 8 s queue retry, upsert with choice_id).
 *
 * Faults injected on purpose: judges losing the network (also across a team
 * change), realtime sockets cut, page reloads mid-answer, a tab closed during a
 * break, rapid answer changes, a host page reload, a host offline at the click,
 * and a burst where every judge answers at once.
 *
 * At the end every stored answer is compared with what each judge last chose,
 * the scores are recomputed independently, and every created row is removed
 * (unless --keep). Rows are tagged LT<runid> so stress/cleanup.mjs also finds them.
 *
 *   PW_DIR=<folder with playwright> node stress/live-event.mjs
 *   PW_DIR=... node stress/live-event.mjs --smoke          (6 judges x 4 teams)
 *   options: --judges 20 --browser-judges 4 --teams 60 --tracks 4
 *            --min-round 20 --max-round 45 --break 3 --keep --headed
 *   env:     BASE_URL (default https://miahjudgesystem.vercel.app), ADMIN_EMAIL
 */

import { createRequire } from 'node:module';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const req = createRequire(process.env.PW_DIR ? `${process.env.PW_DIR}/package.json` : import.meta.url);
const { chromium, devices } = req('playwright');
try { process.loadEnvFile('.env.local'); } catch { /* exported env */ }

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY || !process.env.DATABASE_URL) {
  console.error('Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY / DATABASE_URL');
  process.exit(1);
}
const BASE = (process.env.BASE_URL || 'https://miahjudgesystem.vercel.app').replace(/\/$/, '');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const REF = new URL(SUPABASE_URL).hostname.split('.')[0];

// ---------------------------------------------------------------- config ----

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const SMOKE = Boolean(arg('smoke', false));
const CFG = {
  judges: Number(arg('judges', SMOKE ? 6 : 20)),
  browserJudges: Number(arg('browser-judges', SMOKE ? 2 : 4)),
  teams: Number(arg('teams', SMOKE ? 4 : 60)),
  tracks: Number(arg('tracks', SMOKE ? 2 : 4)),
  minRoundS: Number(arg('min-round', SMOKE ? 8 : 20)),
  maxRoundS: Number(arg('max-round', SMOKE ? 40 : 45)),
  breakMin: Number(arg('break', SMOKE ? 0.4 : 3)),
  keep: Boolean(arg('keep', false)),
  headed: Boolean(arg('headed', false)),
  answerDelayMs: 900,          // simulated judge: think time per question (x0.5..1.5)
  offlineFraction: 0.12,       // simulated judges that lose network for part of a round
  offlineMs: [10000, 30000],
  changeFraction: 0.15,        // simulated answers changed after the first pick
  socketKillFraction: 0.08,    // simulated judges whose realtime socket is cut mid-round
  reloadFraction: 0.05,        // simulated judges that reload mid-round
  breakSleepFraction: 0.4,     // simulated judges that close the laptop during the break
};
CFG.simJudges = CFG.judges - CFG.browserJudges;
const T = CFG.teams;
// Scenario rounds (1-based team numbers)
const R = SMOKE
  ? { reload: 1, offline: 2, across: 3, breakAfter: 2, change: 4, hostReload: 3, hostOffline: 4, burst: 4 }
  : { reload: Math.round(T * 0.13), offline: Math.round(T * 0.25), across: Math.round(T * 0.37), breakAfter: Math.round(T * 0.5),
      change: Math.round(T * 0.67), hostReload: Math.round(T * 0.83), hostOffline: Math.round(T * 0.92), burst: T };

const RUN_ID = new Date().toISOString().replace(/[-:T.]/g, '').slice(2, 12);
const TAG = `LT${RUN_ID}`;
const SID = `lt${RUN_ID.slice(-6)}`;
const OUT = `stress/results/live-${RUN_ID}`;
mkdirSync(OUT, { recursive: true });

const CRITERIA = [
  { text: 'وضوح المشكلة وأهميتها', section: 'المشكلة', weight: 20 },
  { text: 'جودة الحل المقترح وفاعليته', section: 'الحل', weight: 25 },
  { text: 'الأثر على استدامة المياه', section: 'الأثر', weight: 25 },
  { text: 'قابلية التطبيق والتوسع', section: 'التطبيق', weight: 15 },
  { text: 'جودة العرض والفريق', section: 'العرض', weight: 15 },
];
const CHOICES = [
  { text: 'ممتاز', weight: 5 }, { text: 'جيد جدا', weight: 4 }, { text: 'جيد', weight: 3 },
  { text: 'مقبول', weight: 2 }, { text: 'ضعيف', weight: 1 },
];
const TRACKS = ['إدارة الطلب على المياه', 'جودة المياه ومعالجتها', 'المياه والطاقة', 'الزراعة الذكية', 'مسار 5', 'مسار 6'].slice(0, CFG.tracks);
const TEAMS = Array.from({ length: T }, (_, i) => `فريق ${String(i + 1).padStart(2, '0')}`);
const PER_TRACK = Math.ceil(T / CFG.tracks);
const trackOf = (i) => TRACKS[Math.floor(i / PER_TRACK)];
// Each team has a quality level so the ranking is meaningful (0 = best choice)
const QUALITY = TEAMS.map(() => Math.floor(Math.random() * 4));
const pickIndex = (teamIdx) => Math.max(0, Math.min(4, QUALITY[teamIdx] + Math.floor(Math.random() * 3) - 1));

// --------------------------------------------------------------- metrics ----

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 60000).toFixed(1).padStart(5)}m]`, ...a);
const M = {
  run: { tag: TAG, sessionId: SID, base: BASE, supabaseRef: REF, startedAt: new Date().toISOString(), config: CFG, scenarioRounds: R },
  checks: [],          // {id, title, status, details}
  rounds: [],
  errors: [],
  sim: { answerMs: [], written: 0, failed: 0, queuedOffline: 0, replayed: 0, firstPath: { broadcast: 0, dbEvent: 0, poll: 0 },
         delivery: { broadcast: [], dbEvent: [], poll: [] }, socketKills: 0, socketRecoveredMs: [], reloads: 0, reconnects: 0, requests: 0 },
  browser: { pageLoadMs: [], joinMs: [], deliveryMs: [], answerPostMs: [], requests: 0, failedRequests: [], consoleErrors: [], pageErrors: [] },
  host: { clickToHostMs: [], rpc: { leaderboard: [], progress: [], teamAnswers: [] }, requests: 0, dialogs: [], badgeLagMs: [], consoleErrors: [] },
  integrity: [],
};
const check = (id, title, ok, details) => {
  const status = ok === 'INFO' ? 'INFO' : ok ? 'PASS' : 'FAIL';
  M.checks.push({ id, title, status, details });
  log(`${status.padEnd(4)} ${id} ${title} :: ${typeof details === 'string' ? details : JSON.stringify(details)}`);
};
const recordError = (where, e) => {
  M.errors.push({ t: Date.now() - t0, where, message: String(e?.message || e).slice(0, 240) });
  if (M.errors.length > 3000) M.errors.splice(0, 1000);
};
const pct = (arr, p) => (arr.length ? Math.round([...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * p))]) : null);
const stats = (a) => ({ n: a.length, p50: pct(a, 0.5), p95: pct(a, 0.95), p99: pct(a, 0.99), max: a.length ? Math.round(Math.max(...a)) : null });
const waitFor = async (fn, timeout = 30000, step = 100) => {
  const s = Date.now();
  while (Date.now() - s < timeout) { if (await fn().catch(() => false)) return Date.now() - s; await sleep(step); }
  return null;
};

const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const q = async (sql, p) => (await db.query(sql, p)).rows;

function makeClient(counter) {
  return createClient(SUPABASE_URL, ANON_KEY, {
    realtime: { params: { eventsPerSecond: 10 } },
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => { if (counter) counter(); return fetch(input, init); } },
  });
}

// ------------------------------------------------------ RealtimeManager ----
// Same algorithm as src/lib/realtimeManager.ts: ping + channel watchdog (15 s).

class Channels {
  constructor(sb, specs, ping, onResync) { Object.assign(this, { sb, specs, ping, onResync }); this.channels = new Map(); this.lastHeard = Date.now(); }
  start() { this.running = true; for (const s of this.specs) this.build(s); this.timer = setInterval(() => this.check(), 15000); }
  stop() { this.running = false; clearInterval(this.timer); for (const ch of this.channels.values()) this.destroy(ch); this.channels.clear(); }
  async destroy(ch) {
    try { await Promise.race([this.sb.removeChannel(ch), sleep(3000)]); } catch { /* socket gone */ }
    try { ch.teardown(); } catch { /* already */ }
    this.sb.realtime.channels = this.sb.realtime.channels.filter((c) => c !== ch);
  }
  build(spec) {
    const ch = spec.configure(this.sb.channel(spec.name));
    ch.subscribe((status) => { if (status === 'SUBSCRIBED') this.lastHeard = Date.now(); });
    this.channels.set(spec.name, ch);
  }
  joined(name) { const ch = this.channels.get(name); return Boolean(ch && ch.state === 'joined'); }
  allJoined() { return [...this.channels.values()].every((c) => c.state === 'joined') && this.sb.realtime.isConnected(); }
  async check() {
    if (!this.running || this.checking) return;
    this.checking = true;
    try {
      try { await this.ping(); this.lastHeard = Date.now(); } catch (e) { recordError('sim:ping', e); return; }
      const broken = [...this.channels.entries()].filter(([, ch]) => ch.state === 'errored' || ch.state === 'closed');
      if (!this.sb.realtime.isConnected() || Date.now() - this.lastHeard > 60000) {
        M.sim.reconnects++;
        for (const ch of this.channels.values()) await this.destroy(ch);
        this.channels.clear(); this.sb.realtime.connect();
        for (const s of this.specs) this.build(s);
        this.onResync?.();
      } else if (broken.length) {
        M.sim.reconnects++;
        for (const [name, ch] of broken) { await this.destroy(ch); this.channels.delete(name); this.build(this.specs.find((s) => s.name === name)); }
        this.onResync?.();
      }
    } finally { this.checking = false; }
  }
}

// ======================================================= SIMULATED JUDGE ====

class SimJudge {
  constructor(n, questions) {
    this.n = n; this.label = `S${n}`; this.name = `محكم ${String(n).padStart(2, '0')}`;
    this.questions = questions; this.sb = makeClient(() => M.sim.requests++); this.token = crypto.randomUUID();
    this.team = null; this.queue = []; this.offline = false; this.busy = false; this.connected = false;
    this.seen = new Set(); this.answered = new Map(); this.final = new Map(); this.roundSent = null; this.ended = false; this.burst = false;
  }
  async join() {
    const { data: ex, error: fe } = await this.sb.from('judges').select('*').eq('name', this.name).eq('session_id', SID).maybeSingle();
    if (fe) throw fe;
    if (ex) {
      const { data, error } = await this.sb.from('judges').update({ judge_token: this.token, last_seen_at: new Date().toISOString() }).eq('id', ex.id).select().single();
      if (error) throw error; this.id = data.id;
    } else {
      const { data, error } = await this.sb.from('judges').insert({ name: this.name, judge_token: this.token, session_id: SID, last_seen_at: new Date().toISOString() }).select().single();
      if (error) throw error; this.id = data.id;
    }
    // initial state, exactly like JudgePage's getSessionDetail
    const { data: s, error: se } = await this.sb.from('sessions').select('current_team_id, status').eq('session_id', SID).single();
    if (se) throw se;
    this.initialTeam = s.current_team_id;
  }
  subscribe() {
    const poll = async () => {
      const { data, error } = await this.sb.from('sessions').select('current_team_id, status').eq('session_id', SID).maybeSingle();
      if (error || !data) throw error || new Error('session missing');
      this.apply(data.current_team_id, data.status, 'poll');
    };
    this.ch = new Channels(this.sb, [
      { name: `session-${SID}`, configure: (c) => c.on('broadcast', { event: 'team-change' }, (m) => { const p = m.payload || {}; this.apply(p.currentTeam, p.status || 'active', 'broadcast'); }) },
      { name: `session-row-${SID}`, configure: (c) => c.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `session_id=eq.${SID}` }, (p) => this.apply(p.new.current_team_id, p.new.status, 'dbEvent')) },
    ], poll, () => { poll().catch(() => {}); this.flush(); });
    this.ch.start();
    this.pollTimer = setInterval(() => { if (!this.ch.allJoined()) poll().catch(() => {}); }, 4000);
    this.queueTimer = setInterval(() => this.flush(), 8000);
    this.presenceTimer = setInterval(() => { this.sb.from('judges').update({ last_seen_at: new Date().toISOString() }).eq('id', this.id).then(() => {}, () => {}); }, 60000);
    this.connected = true;
  }
  disconnect() { clearInterval(this.pollTimer); clearInterval(this.queueTimer); clearInterval(this.presenceTimer); this.ch?.stop(); this.connected = false; }
  async rejoin() {
    const { data, error } = await this.sb.from('judges').select('id').eq('name', this.name).eq('judge_token', this.token).single();
    if (error) recordError('sim:rejoin', error); else this.id = data.id;
    this.subscribe();
    // getSessionDetail on load
    const { data: s } = await this.sb.from('sessions').select('current_team_id, status').eq('session_id', SID).single();
    if (s) this.apply(s.current_team_id, s.status, 'poll');
    await this.flush();
  }
  apply(team, status, path) {
    if (status === 'completed') { this.ended = true; return; }
    if (!team || team === this.team) return;
    this.team = team;
    if (!this.seen.has(team)) {
      this.seen.add(team);
      M.sim.firstPath[path]++;
      if (this.roundSent) M.sim.delivery[path].push(Date.now() - this.roundSent);
    }
    this.answerAll().catch((e) => recordError('sim:answerAll', e));
  }
  killSocket() {
    M.sim.socketKills++;
    const s = Date.now();
    this.sb.realtime.disconnect();
    const iv = setInterval(() => {
      if (this.ch?.joined(`session-${SID}`)) { M.sim.socketRecoveredMs.push(Date.now() - s); clearInterval(iv); }
      else if (Date.now() - s > 120000) { recordError('sim:socketNeverRecovered', this.label); clearInterval(iv); }
    }, 500);
  }
  async reload() {
    M.sim.reloads++;
    this.abort = true; this.disconnect();
    await sleep(1500 + Math.random() * 2500);
    while (this.busy) await sleep(50);
    this.abort = false;
    await this.rejoin();
    if (this.team && this.doneTeam !== this.team) this.answerAll().catch((e) => recordError('sim:resume', e));
  }
  enqueue(qn, choiceIdx) {
    const team = this.team; const ch = qn.choices[choiceIdx];
    if (!this.answered.has(team)) this.answered.set(team, new Set());
    this.answered.get(team).add(qn.id);
    this.final.set(`${team}|${qn.id}`, ch.text);
    const key = `${team}|${qn.id}`;
    this.queue = this.queue.filter((i) => i.key !== key);
    this.queue.push({ key, session_id: SID, team_id: team, judge_id: this.id, question_id: qn.id, choice_id: ch.id, answer: ch.text, offline: this.offline });
    if (this.offline) M.sim.queuedOffline++;
  }
  async flush() {
    if (this.flushing || this.offline || !this.queue.length) return;
    this.flushing = true;
    try {
      while (this.queue.length && !this.offline) {
        const it = this.queue[0];
        const s = Date.now();
        const { error } = await this.sb.from('answers').upsert(
          { session_id: it.session_id, team_id: it.team_id, judge_id: it.judge_id, question_id: it.question_id, choice_id: it.choice_id, answer: it.answer, updated_at: new Date().toISOString() },
          { onConflict: 'session_id,team_id,judge_id,question_id' }).select('id').single();
        if (error) { M.sim.failed++; recordError('sim:upsertAnswer', error); break; }
        M.sim.answerMs.push(Date.now() - s); M.sim.written++;
        if (it.offline) M.sim.replayed++;
        this.queue.shift();
      }
    } finally { this.flushing = false; }
  }
  async answerAll() {
    if (this.busy) return;
    this.busy = true;
    const team = this.team; const teamIdx = TEAMS.indexOf(team);
    try {
      if (!this.burst && Math.random() < CFG.offlineFraction) {
        this.offline = true;
        const [lo, hi] = CFG.offlineMs;
        setTimeout(() => { this.offline = false; this.flush(); }, lo + Math.random() * (hi - lo));
      }
      const already = this.answered.get(team) || new Set();
      for (const qn of this.questions) {
        if (this.ended || this.team !== team || this.abort) break;
        if (already.has(qn.id)) continue;
        if (!this.burst) await sleep(CFG.answerDelayMs * (0.5 + Math.random()));
        this.enqueue(qn, pickIndex(teamIdx));
        if (this.burst) this.flush(); else await this.flush();
        if (!this.burst && Math.random() < CFG.changeFraction) {
          await sleep(300);
          this.enqueue(qn, pickIndex(teamIdx));
          await this.flush();
        }
      }
      if (this.burst) { while (this.flushing) await sleep(20); await this.flush(); }
      if (!this.abort && this.team === team) this.doneTeam = team;
    } finally {
      this.busy = false;
      // the team changed while this judge was still answering: start on the new one (the page shows it at once)
      if (!this.ended && !this.abort && this.team && this.team !== team) this.answerAll().catch((e) => recordError('sim:answerAll', e));
    }
  }
}

// ========================================================= BROWSER JUDGE ====

const DEVICE = (() => { const { defaultBrowserType, ...d } = devices['iPad Pro 11']; return d; })();

class BrowserJudge {
  constructor(browser, n) {
    this.browser = browser; this.n = n; this.label = `B${n}`; this.name = `محكم آيباد ${n}`;
    this.offline = false; this.sockets = new Set(); this.final = new Map(); this.busyScenario = false;
  }
  async context() {
    this.ctx = await this.browser.newContext({ ...DEVICE, locale: 'ar-SA', timezoneId: 'Asia/Riyadh' });
    // Proxy the realtime socket so "network lost" also cuts it (setOffline alone keeps open sockets)
    await this.ctx.routeWebSocket(/supabase\.co\/realtime/, (ws) => {
      if (this.offline) { ws.close({ code: 4000, reason: 'offline' }); return; }
      const server = ws.connectToServer();
      this.sockets.add(ws);
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => ws.send(m));
      ws.onClose(() => { this.sockets.delete(ws); server.close(); ws.close(); });
      server.onClose(() => { this.sockets.delete(ws); ws.close(); });
    });
  }
  watch(page) {
    page.on('dialog', (d) => { M.browser.consoleErrors.push({ judge: this.label, dialog: d.message().slice(0, 120) }); d.accept().catch(() => {}); });
    page.on('pageerror', (e) => M.browser.pageErrors.push({ judge: this.label, t: Date.now() - t0, e: String(e).slice(0, 200) }));
    page.on('console', (m) => { if (m.type() === 'error') M.browser.consoleErrors.push({ judge: this.label, t: Date.now() - t0, offline: this.offline, text: m.text().slice(0, 160) }); });
    page.on('requestfailed', (r) => { if (!this.offline) M.browser.failedRequests.push({ judge: this.label, t: Date.now() - t0, url: r.url().replace(/^https:\/\/[^/]+/, '').slice(0, 70), err: r.failure()?.errorText }); });
    page.on('requestfinished', (r) => {
      if (!r.url().includes('supabase.co')) return;
      M.browser.requests++;
      if (r.method() === 'POST' && r.url().includes('/rest/v1/answers')) { const tm = r.timing(); if (tm.responseEnd > 0) M.browser.answerPostMs.push(tm.responseEnd); }
    });
  }
  async open() {
    this.page = await this.ctx.newPage();
    this.watch(this.page);
    const s = Date.now();
    await this.page.goto(`${BASE}/judge/${SID}`, { waitUntil: 'load' });
    M.browser.pageLoadMs.push(Date.now() - s);
    return this.page;
  }
  async join() {
    const s = Date.now();
    await this.page.locator('#judgeName').waitFor({ timeout: 30000 });
    await this.page.fill('#judgeName', this.name);
    await this.page.click('button:has-text("انضمام للجلسة")');
    await this.page.locator('.judge-team-banner').waitFor({ timeout: 30000 });
    M.browser.joinMs.push(Date.now() - s);
    this.id = await this.judgeId();
  }
  async judgeId() { return this.page.evaluate((sid) => { try { return JSON.parse(localStorage.getItem(`judge_${sid}`)).id; } catch { return null; } }, SID); }
  async shownTeam() { return (await this.page.locator('.judge-team-banner .team-name').textContent({ timeout: 2000 }).catch(() => ''))?.trim(); }
  async waitTeam(team, timeout = 40000) {
    return waitFor(async () => (await this.shownTeam()) === team && (await this.page.locator('.question-block').count()) > 0, timeout, 50);
  }
  async tap(qi, ci, team) {
    await this.page.locator('.question-block').nth(qi).locator('.answer-btn').nth(ci).click({ timeout: 10000 });
    this.final.set(`${team}|${this.qids[qi]}`, CHOICES[ci].text);
  }
  async answer(team, qis, delay = 350) {
    const ti = TEAMS.indexOf(team);
    for (const qi of qis) { await this.tap(qi, pickIndex(ti), team); await sleep(delay * (0.6 + Math.random() * 0.8)); }
  }
  async submit() { await this.page.click('button:has-text("إرسال الإجابات النهائية")', { timeout: 5000 }).catch(() => {}); }
  async pending() {
    return this.page.evaluate((prefix) => {
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(prefix)) return JSON.parse(localStorage.getItem(k)).length; }
      return 0;
    }, `answerQueue_${SID}_`).catch(() => -1);
  }
  async selectedTexts() {
    return this.page.$$eval('.question-block', (bs) => bs.map((b) => b.querySelector('.answer-btn.selected div')?.textContent.trim() ?? null));
  }
  async goOffline() { this.offline = true; await this.ctx.setOffline(true); for (const ws of [...this.sockets]) ws.close({ code: 4000, reason: 'network lost' }); }
  async goOnline() { this.offline = false; await this.ctx.setOffline(false); }
  /** A normal round: wait for the team, answer every question (sometimes change one), submit. */
  async normalRound(team) {
    const ms = await this.waitTeam(team);
    if (ms === null) { recordError(`browser:${this.label}`, `team ${team} not shown within 40 s (shows "${await this.shownTeam()}")`); return; }
    await this.answer(team, [0, 1, 2, 3, 4]);
    if (Math.random() < 0.1) await this.tap(Math.floor(Math.random() * 5), pickIndex(TEAMS.indexOf(team)), team);
    await this.submit();
  }
}

// ================================================================= HOST ====

class HostPage {
  constructor(browser, session) { this.browser = browser; this.session = session; this.offline = false; this.sockets = new Set(); }
  async open() {
    this.ctx = await this.browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ar-SA', timezoneId: 'Asia/Riyadh' });
    await this.ctx.addInitScript(([k, v]) => { if (!localStorage.getItem(k)) localStorage.setItem(k, v); }, [`sb-${REF}-auth-token`, JSON.stringify(this.session)]);
    await this.ctx.routeWebSocket(/supabase\.co\/realtime/, (ws) => {
      if (this.offline) { ws.close({ code: 4000, reason: 'offline' }); return; }
      const server = ws.connectToServer(); this.sockets.add(ws);
      ws.onMessage((m) => server.send(m)); server.onMessage((m) => ws.send(m));
      ws.onClose(() => { this.sockets.delete(ws); server.close(); ws.close(); }); server.onClose(() => { this.sockets.delete(ws); ws.close(); });
    });
    this.page = await this.ctx.newPage();
    this.page.on('dialog', (d) => { M.host.dialogs.push({ t: Date.now() - t0, round: this.round, type: d.type(), message: d.message().slice(0, 300) }); d.accept().catch(() => {}); });
    this.page.on('console', (m) => { if (m.type() === 'error') M.host.consoleErrors.push({ t: Date.now() - t0, offline: this.offline, text: m.text().slice(0, 160) }); });
    this.page.on('requestfinished', (r) => {
      const u = r.url(); if (!u.includes('supabase.co')) return;
      M.host.requests++;
      const tm = r.timing(); if (!(tm.responseEnd > 0)) return;
      if (u.includes('/rpc/session_leaderboard')) M.host.rpc.leaderboard.push(tm.responseEnd);
      else if (u.includes('/rpc/session_team_progress')) M.host.rpc.progress.push(tm.responseEnd);
      else if (r.method() === 'GET' && u.includes('/rest/v1/answers')) M.host.rpc.teamAnswers.push(tm.responseEnd);
    });
    await this.page.goto(`${BASE}/host/${SID}/control`, { waitUntil: 'load' });
    await this.page.locator('button:has-text("بدء التحكيم")').waitFor({ timeout: 30000 });
  }
  teamText() { return this.page.locator('.team-display .team-name').first().textContent({ timeout: 3000 }).then((t) => t.trim()).catch(() => ''); }
  badge() { return this.page.locator('.badge', { hasText: 'أكملوا' }).first().textContent({ timeout: 1000 }).then((t) => t.trim()).catch(() => ''); }
  nextBtn() { return this.page.locator('.btn-group button.btn-primary', { hasText: 'التالي' }); }
  async clickStart() { await this.page.click('button:has-text("بدء التحكيم")'); }
  async clickNext() { await this.nextBtn().click({ timeout: 10000 }); }
  async waitShows(team, timeout = 20000) { return waitFor(async () => (await this.teamText()) === team, timeout, 50); }
  async goOffline() { this.offline = true; await this.ctx.setOffline(true); for (const ws of [...this.sockets]) ws.close({ code: 4000, reason: 'network lost' }); }
  async goOnline() { this.offline = false; await this.ctx.setOffline(false); }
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

const FINGERPRINT_SQL = `
  select 'sessions' t, count(*)::int n, md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) h from sessions x where session_id <> $1
  union all select 'session_teams', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.session_id, x.name), '')) from session_teams x where session_id <> $1
  union all select 'session_questions', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.session_id, x.question_id), '')) from session_questions x where session_id <> $1
  union all select 'judges', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from judges x where session_id is distinct from $1
  union all select 'answers', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from answers x where session_id is distinct from $1
  union all select 'session_results', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from session_results x where session_id <> $1
  union all select 'question_banks', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from question_banks x where name not like $2
  union all select 'questions', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from questions x where bank_id not in (select id from question_banks where name like $2) or bank_id is null
  union all select 'question_choices', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from question_choices x where question_id not in (select id from questions where bank_id in (select id from question_banks where name like $2))
  union all select 'teams', count(*), md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) from teams x`;
const fingerprint = async () => Object.fromEntries((await q(FINGERPRINT_SQL, [SID, `${TAG}%`])).map((r) => [r.t, `${r.n}:${r.h.slice(0, 10)}`]));

async function setup(admin, hostId) {
  const { data: bankId, error: be } = await admin.rpc('create_question_bank', {
    p_name: `${TAG} بنك بروفة مياهثون`,
    p_questions: CRITERIA.map((c) => ({ ...c, choices: CHOICES })),
  });
  if (be) throw be;
  const { data: qrows, error: qe } = await admin.from('questions').select('id, text, weight, question_choices(id, text, weight, position)').eq('bank_id', bankId);
  if (qe) throw qe;
  const questions = CRITERIA.map((c) => qrows.find((r) => r.text === c.text)).map(({ question_choices, ...r }) => ({ ...r, choices: question_choices.sort((a, b) => a.position - b.position) }));
  const { error: se } = await admin.from('sessions').insert({
    name: `${TAG} load test session — بروفة مياهثون ${CFG.judges}×${T}`, session_id: SID, host_token: crypto.randomUUID(), host_id: hostId,
    status: 'active', current_team_index: 0, current_team_id: null, total_points: 100,
  });
  if (se) throw se;
  const { error: te } = await admin.from('session_teams').insert(TEAMS.map((name, position) => ({ session_id: SID, name, position, track: trackOf(position) })));
  if (te) throw te;
  const { error: sqe } = await admin.from('session_questions').insert(questions.map((qn, position) => ({ session_id: SID, question_id: qn.id, position })));
  if (sqe) throw sqe;
  return { bankId, questions };
}

async function cleanup() {
  await db.query('begin');
  try {
    const out = {};
    const del = async (k, sql, p) => { out[k] = (await db.query(sql, p)).rowCount; };
    await del('answers', 'delete from answers where session_id=$1', [SID]);
    await del('session_results', 'delete from session_results where session_id=$1', [SID]);
    await del('judges', 'delete from judges where session_id=$1', [SID]);
    await del('sessions', 'delete from sessions where session_id=$1', [SID]);
    await del('questions', 'delete from questions where bank_id in (select id from question_banks where name like $1)', [`${TAG}%`]);
    await del('question_banks', 'delete from question_banks where name like $1', [`${TAG}%`]);
    await db.query('commit');
    return out;
  } catch (e) { await db.query('rollback'); throw e; }
}

// ============================================================ INTEGRITY =====

async function integrity({ questions, sims, bjs, maxPoints }) {
  const add = (id, title, ok, details) => { M.integrity.push({ id, title, status: ok ? 'PASS' : 'FAIL', details }); check(id, title, ok, details); };
  const expected = CFG.judges * T * CFG.qCount;
  const rows = await q(`select a.team_id, a.question_id, a.judge_id, a.answer, a.choice_id, a.points::float8 points, c.weight::float8 cw
                          from answers a left join question_choices c on c.id = a.choice_id where a.session_id=$1`, [SID]);
  const keys = new Set(rows.map((r) => `${r.team_id}|${r.judge_id}|${r.question_id}`));
  add('I01', 'Every judge answered every question of every team', rows.length === expected, `${rows.length} answers stored, expected ${CFG.judges}×${T}×${CFG.qCount} = ${expected}`);
  add('I02', 'No duplicate answers', keys.size === rows.length, `${rows.length} rows, ${keys.size} distinct judge/team/question`);

  // Final choice of every judge == stored answer (catches lost or out-of-order writes)
  const byKey = new Map(rows.map((r) => [`${r.judge_id}|${r.team_id}|${r.question_id}`, r]));
  let mism = 0, missing = 0; const samples = [];
  for (const j of [...sims, ...bjs]) {
    for (const [k, text] of j.final) {
      const [team, qid] = k.split('|');
      const r = byKey.get(`${j.id}|${team}|${qid}`);
      if (!r) { missing++; if (samples.length < 5) samples.push(`${j.label} ${team} missing`); }
      else if (r.answer !== text) { mism++; if (samples.length < 5) samples.push(`${j.label} ${team}: chose ${text}, stored ${r.answer}`); }
    }
  }
  const finals = [...sims, ...bjs].reduce((s, j) => s + j.final.size, 0);
  add('I03', 'Stored answer = the last choice each judge made (browser and simulated)', mism === 0 && missing === 0, `${finals} final choices checked, ${mism} different, ${missing} missing${samples.length ? ' — ' + samples.join('; ') : ''}`);

  // Server points = max points of the question x choice weight / 5
  const badPts = rows.filter((r) => Math.abs(r.points - (maxPoints.get(r.question_id) * r.cw) / 5) > 1e-4);
  add('I04', 'Server-side points of every answer are correct', badPts.length === 0, `${rows.length} answers, ${badPts.length} wrong`);

  // Independent score: per question, average of the judges, summed (computed in JS from the stored choices)
  const per = new Map();
  for (const r of rows) {
    const k = `${r.team_id}|${r.question_id}`;
    const v = per.get(k) || { s: 0, n: 0 }; v.s += (maxPoints.get(r.question_id) * r.cw) / 5; v.n++; per.set(k, v);
  }
  const score = new Map(TEAMS.map((t) => [t, 0]));
  for (const [k, v] of per) { const t = k.split('|')[0]; score.set(t, score.get(t) + v.s / v.n); }
  const lb = await q('select team_id, track, total_points::float8 total, overall_rank::int o, track_rank::int tr, judge_count::int jc from session_leaderboard($1)', [SID]);
  const lbBad = lb.filter((r) => Math.abs(r.total - Math.round(score.get(r.team_id) * 100) / 100) > 0.0051);
  add('I05', 'Leaderboard = scores recomputed independently from the answers', lbBad.length === 0 && lb.length === T, `${lb.length} teams, ${lbBad.length} differ`);
  const maxTeam = Math.max(...lb.map((r) => r.total));
  add('I06', 'Scores are out of 100', maxTeam <= 100 && lb.every((r) => r.jc === CFG.judges), `best ${maxTeam.toFixed(2)}, every team judged by ${CFG.judges} judges: ${lb.every((r) => r.jc === CFG.judges)}`);

  // Ranks recomputed in JS (ties share a place, like rank())
  const rank = (list) => { const m = new Map(); list.sort((a, b) => b.s - a.s); list.forEach((x, i) => m.set(x.t, i > 0 && Math.abs(list[i - 1].s - x.s) < 0.005 ? m.get(list[i - 1].t) : i + 1)); return m; };
  const r2 = (t) => Math.round(score.get(t) * 100) / 100;
  const res = await q('select team_id, track, total_points::float8 total, overall_rank::int o, track_rank::int tr from session_results where session_id=$1', [SID]);
  const stored = new Map(res.map((r) => [r.team_id, r.total]));
  const ov = rank(TEAMS.map((t) => ({ t, s: stored.get(t) ?? -1 })));
  const trk = new Map(); for (const tr of TRACKS) for (const [t, v] of rank(TEAMS.filter((t, i) => trackOf(i) === tr).map((t) => ({ t, s: stored.get(t) ?? -1 })))) trk.set(t, v);
  const resBad = res.filter((r) => r.o !== ov.get(r.team_id) || r.tr !== trk.get(r.team_id) || Math.abs(r.total - r2(r.team_id)) > 0.0051 || r.track !== trackOf(TEAMS.indexOf(r.team_id)));
  add('I07', 'Saved final results: one row per team with correct total, track, overall and track rank', res.length === T && resBad.length === 0, `${res.length}/${T} rows, ${resBad.length} wrong`);
  const ties = [...new Set(res.filter((r) => res.some((o) => o !== r && o.o === r.o)).map((r) => r.o))].length;
  const podium = TRACKS.map((tr) => ({ track: tr, top3: res.filter((r) => r.track === tr && r.tr <= 3).sort((a, b) => a.tr - b.tr).map((r) => `${r.tr}. ${r.team_id} (${r.total})`) }));
  add('I08', 'Every track has a top 3', podium.every((p) => p.top3.length >= Math.min(3, TEAMS.filter((t, i) => trackOf(i) === p.track).length)), `${podium.map((p) => `${p.track}: ${p.top3.join(', ')}`).join(' | ')}; tied places overall: ${ties}`);
  M.run.podium = podium;
  M.run.overallTop5 = res.sort((a, b) => a.o - b.o).slice(0, 5).map((r) => `${r.o}. ${r.team_id} — ${r.track} — ${r.total}`);

  const [{ n: jn }] = await q('select count(*)::int n from judges where session_id=$1', [SID]);
  add('I09', 'Exactly one judge record per judge (reloads, rejoins and the closed tab made no duplicates)', jn === CFG.judges, `${jn}/${CFG.judges}`);
  const [{ status }] = await q('select status from sessions where session_id=$1', [SID]);
  add('I10', 'Session marked completed', status === 'completed', status);
  const pend = await Promise.all(bjs.map(async (b) => `${b.label}:${await b.pending()}`));
  add('I11', 'No answers left waiting on any browser judge', pend.every((p) => p.endsWith(':0')), pend.join(' '));
  add('I12', 'No answers left waiting on any simulated judge', sims.every((s) => s.queue.length === 0), sims.filter((s) => s.queue.length).map((s) => `${s.label}:${s.queue.length}`).join(' ') || 'all empty');
}

// ================================================================== MAIN ====

async function main() {
  console.log('='.repeat(80));
  console.log(`LIVE EVENT REHEARSAL ${TAG} | session ${SID} | ${CFG.judges} judges (${CFG.browserJudges} real browsers) x ${T} teams x ${CRITERIA.length} criteria`);
  console.log(`site ${BASE} | database ${REF} (PRODUCTION) | scenario rounds ${JSON.stringify(R)}`);
  console.log('='.repeat(80));
  await db.connect();
  CFG.qCount = CRITERIA.length;
  M.run.fingerprintBefore = await fingerprint();

  // ---- P1 setup as the admin ----
  const session = await adminSession();
  const admin = makeClient();
  await admin.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
  const { questions } = await setup(admin, session.user.id);
  const sq = await q('select question_id, max_points::float8 mp from session_questions where session_id=$1', [SID]);
  const maxPoints = new Map(sq.map((r) => [r.question_id, r.mp]));
  const mpList = questions.map((qn) => maxPoints.get(qn.id));
  check('P1', `Admin creates bank + session: ${T} teams in tracks, criteria worth their weights`, mpList.join(',') === CRITERIA.map((c) => c.weight).join(','),
    `points per criterion ${mpList.join(' / ')} (expected ${CRITERIA.map((c) => c.weight).join(' / ')}); ${T} teams in ${CFG.tracks} tracks; judge link ${BASE}/judge/${SID}`);

  const browser = await chromium.launch({ channel: 'chrome', headless: !CFG.headed });
  M.run.browser = `Chrome ${browser.version()} (headless, iPad Pro 11 viewport for judges)`;
  const host = new HostPage(browser, session);
  const sims = []; const bjs = [];
  try {
    await host.open();
    check('P2', 'Host control page opens on the live site, signed in, before start', true, `${BASE}/host/${SID}/control`);

    // ---- P3 judges join before the start ----
    for (let i = 1; i <= CFG.browserJudges; i++) {
      const b = new BrowserJudge(browser, i);
      await b.context(); await b.open(); await b.join();
      b.qids = questions.map((qn) => qn.id);
      bjs.push(b);
    }
    for (let i = 1; i <= CFG.simJudges; i++) {
      const s = new SimJudge(i, questions);
      await s.join(); s.subscribe(); sims.push(s);
      await sleep(60);
    }
    await sleep(3000);
    const bWaiting = await Promise.all(bjs.map(async (b) => (await b.page.getByText('في انتظار بدء التحكيم').count()) > 0 && (await b.page.locator('.answer-btn').count()) === 0));
    const [{ cur }] = await q('select current_team_id cur from sessions where session_id=$1', [SID]);
    const hostWaitText = await host.teamText();
    check('P3', 'All judges join through the link and wait: no team, no answer buttons, host sees them waiting',
      bWaiting.every(Boolean) && sims.every((s) => s.initialTeam === null) && cur === null && hostWaitText.startsWith(String(CFG.judges)),
      { browserWaiting: `${bWaiting.filter(Boolean).length}/${bjs.length}`, simulatedJoined: sims.length, currentTeamInDb: cur, hostShows: hostWaitText,
        pageLoadMs: stats(M.browser.pageLoadMs), joinMs: stats(M.browser.joinMs) });

    // ---- P4 rounds ----
    let pendingAcross = null;       // background promise of the offline-across-a-team-change scenario
    let nextRoundStarted = null;    // resolves when the next round's click happened
    for (let i = 0; i < T; i++) {
      const team = TEAMS[i]; const rn = i + 1;
      host.round = rn;
      const away = new Set();

      if (rn === R.hostReload && rn > 1) {
        const s = Date.now();
        await host.page.reload({ waitUntil: 'load' });
        const restored = await host.waitShows(TEAMS[i - 1], 30000);
        await host.nextBtn().waitFor({ timeout: 20000 });
        const counter = await host.page.locator('.card-title span', { hasText: 'الفريق الحالي' }).first().textContent().catch(() => '');
        check('S07', 'Host reloads the control page mid-event: it reopens on the current team and continues', restored !== null && counter.includes(`(${i}/${T})`),
          { reopenedOn: await host.teamText(), counter: counter.trim(), ms: Date.now() - s });
      }
      if (rn === R.burst) sims.forEach((s) => { s.burst = true; });

      let hostOfflineResult = null;
      if (rn === R.hostOffline && rn > 1) {
        await host.goOffline();
        const dialogsBefore = M.host.dialogs.length;
        await host.clickNext().catch(() => {});
        await sleep(4000);
        const [{ cur: c1 }] = await q('select current_team_id cur from sessions where session_id=$1', [SID]);
        const alertShown = M.host.dialogs.slice(dialogsBefore).find((d) => d.type === 'alert');
        await host.goOnline();
        await sleep(3000);
        hostOfflineResult = { dbStillOnPrevious: c1 === TEAMS[i - 1], alert: alertShown?.message || null };
      }

      // ---- the click ----
      const clickAt = Date.now();
      for (const s of sims) s.roundSent = clickAt;
      if (rn === 1) await host.clickStart(); else await host.clickNext();
      nextRoundStarted?.resolve?.();
      const hostMs = await host.waitShows(team, 20000);
      if (hostMs !== null) M.host.clickToHostMs.push(hostMs);
      if (hostOfflineResult) {
        check('S08', 'Host offline at the click: error shown, nothing changes; works on the next click once back online',
          hostOfflineResult.dbStillOnPrevious && Boolean(hostOfflineResult.alert) && hostMs !== null, { ...hostOfflineResult, retryShownAfterMs: hostMs });
      }
      if (rn === 1) {
        const second = await admin.from('sessions').update({ current_team_index: 0, current_team_id: TEAMS[0] }).eq('session_id', SID).is('current_team_id', null).select('session_id');
        check('S00', 'Start guard: starting again after the start does not send judges back to team 1', !second.error && second.data?.length === 0,
          { rowsChanged: second.data?.length ?? null, note: 'database guard of startSession(); the control page itself starts with goToTeam(0)' });
      }

      // ---- browser judges ----
      const bTasks = bjs.map(async (b, k) => {
        if (b.busyScenario) return;
        const deliveredIn = await b.waitTeam(team, 40000);
        if (deliveredIn !== null) {
          const ms = Date.now() - clickAt;
          M.browser.deliveryMs.push(ms);
          (M.browser.deliverySamples ||= []).push({ round: rn, judge: b.label, ms });
          if (ms > 2000) log(`  slow team change: ${b.label} saw ${team} after ${ms} ms`);
        }
        const role = (name) => k === ({ reload: 0, offline: 1 % bjs.length, across: 2 % bjs.length, change: 3 % bjs.length })[name];
        if (rn === R.reload && role('reload')) {
          await b.answer(team, [0, 1]);
          const s = Date.now();
          await b.page.reload({ waitUntil: 'load' });
          await b.waitTeam(team, 30000);
          await sleep(1500);
          const sel = await b.selectedTexts();
          const kept = sel[0] === b.final.get(`${team}|${b.qids[0]}`) && sel[1] === b.final.get(`${team}|${b.qids[1]}`);
          await b.answer(team, [2, 3, 4]); await b.submit();
          check('S01', 'Judge page reloaded mid-answer: same team, earlier answers still selected, judging continues', kept, { selectedAfterReload: sel, ms: Date.now() - s });
        } else if (rn === R.offline && role('offline')) {
          await b.answer(team, [0]);
          await b.goOffline();
          await b.answer(team, [1, 2, 3, 4]);
          await sleep(1000);
          const waiting = await b.pending();
          const banner = await b.page.locator('.alert-warning').textContent().catch(() => '');
          await sleep(12000);
          const s = Date.now();
          await b.goOnline();
          const sentIn = await waitFor(async () => (await b.pending()) === 0, 30000, 200);
          await b.submit();
          check('S02', 'Judge loses the network mid-answer: answers wait on the iPad and are sent when it is back', waiting === 4 && sentIn !== null,
            { waitingWhileOffline: waiting, offlineBannerShown: banner.includes('لا يوجد اتصال'), sentAfterReconnectMs: sentIn !== null ? Date.now() - s : null });
        } else if (rn === R.across && role('across') && rn < T) {
          b.busyScenario = true; away.add(b.label);
          await b.answer(team, [0, 1]);
          await b.goOffline();
          await b.answer(team, [2, 3, 4]); await b.submit();
          const waiting = await b.pending();
          const nextTeam = TEAMS[i + 1];
          let resolve; nextRoundStarted = { promise: new Promise((r) => { resolve = r; }) }; nextRoundStarted.resolve = resolve;
          pendingAcross = (async () => {
            await nextRoundStarted.promise; nextRoundStarted = null;
            const stillOld = await b.shownTeam();
            await sleep(8000);
            const s = Date.now();
            await b.goOnline();
            const sentIn = await waitFor(async () => (await b.pending()) === 0, 30000, 200);
            const caughtUp = await b.waitTeam(nextTeam, 30000);
            const switchedMs = caughtUp !== null ? Date.now() - s : null;
            await b.answer(nextTeam, [0, 1, 2, 3, 4]); await b.submit();
            b.busyScenario = false;
            check('S03', 'Judge offline while the host moves on: finishes the old team offline, then sends it and jumps to the new team',
              waiting === 3 && stillOld === team && sentIn !== null && switchedMs !== null,
              { waitingWhileOffline: waiting, screenWhileOffline: stillOld, sentAfterReconnectMs: sentIn !== null ? Date.now() - s : null, showedNewTeamAfterMs: switchedMs });
          })().catch((e) => { b.busyScenario = false; recordError('S03', e); });
        } else if (rn === R.change && role('change')) {
          const s = Date.now();
          for (const ci of [0, 4, 2, 2, 1, 1]) { await b.tap(0, ci, team); await sleep(90); }
          await b.answer(team, [1, 2, 3, 4]); await b.submit();
          await waitFor(async () => (await b.pending()) === 0, 15000, 200);
          const [{ answer } = {}] = await q('select answer from answers where session_id=$1 and team_id=$2 and judge_id=$3 and question_id=$4', [SID, team, b.id, b.qids[0]]);
          check('S04', 'Judge changes an answer 5 times within half a second (with double taps): the last choice is stored', answer === CHOICES[1].text,
            { taps: 'ممتاز→ضعيف→جيد→جيد→جيد جدا→جيد جدا', stored: answer, ms: Date.now() - s });
        } else {
          await b.answer(team, [0, 1, 2, 3, 4]);
          if (Math.random() < 0.1) await b.tap(Math.floor(Math.random() * 5), pickIndex(i), team);
          await b.submit();
        }
      });

      // ---- simulated judge faults ----
      if (rn !== R.burst) {
        for (const s of sims) {
          if (!s.connected) continue;
          if (Math.random() < CFG.socketKillFraction) setTimeout(() => s.killSocket(), 500 + Math.random() * 3000);
          else if (Math.random() < CFG.reloadFraction) setTimeout(() => s.reload().catch((e) => recordError('sim:reload', e)), 1000 + Math.random() * 3000);
        }
      }

      // ---- wait for completion (from the database), at least minRound ----
      const ids = new Map([...sims.map((s) => [s.id, s.label]), ...bjs.filter((b) => !away.has(b.label)).map((b) => [b.id, b.label])]);
      // host progress badge must reach "<done>/<judges> أكملوا" once the database has every answer
      const want = `${CFG.judges - away.size}/${CFG.judges}`;
      let allDoneAt = null; let badgeOkAt = null; let missingAtEnd = [];
      while (Date.now() - clickAt < CFG.maxRoundS * 1000) {
        const rows = await q('select judge_id, count(*)::int n from answers where session_id=$1 and team_id=$2 group by 1', [SID, team]);
        const m = new Map(rows.map((r) => [r.judge_id, r.n]));
        missingAtEnd = [...ids.keys()].filter((id) => (m.get(id) || 0) < CFG.qCount).map((id) => ids.get(id));
        if (!missingAtEnd.length && allDoneAt === null) allDoneAt = Date.now();
        if (allDoneAt !== null && badgeOkAt === null && (await host.badge()).startsWith(want)) badgeOkAt = Date.now();
        if (allDoneAt !== null && Date.now() - clickAt >= CFG.minRoundS * 1000 && (badgeOkAt !== null || Date.now() - allDoneAt > 8000)) break;
        await sleep(allDoneAt ? 150 : 600);
      }
      if (badgeOkAt !== null) M.host.badgeLagMs.push(badgeOkAt - allDoneAt);
      await Promise.race([Promise.all(bTasks), sleep(5000)]);
      const badgeAtDone = await host.badge();
      const delivered = sims.filter((s) => s.seen.has(team)).length;
      const round = { round: rn, team, track: trackOf(i), hostMs, completeMs: allDoneAt ? allDoneAt - clickAt : null, roundMs: Date.now() - clickAt,
        simDelivered: `${delivered}/${sims.length}`, away: [...away], notDoneAtDeadline: allDoneAt ? [] : missingAtEnd, hostBadge: badgeAtDone };
      M.rounds.push(round);
      log(`team ${String(rn).padStart(2)}/${T} ${team} [${trackOf(i)}] host ${hostMs}ms, all answers in ${round.completeMs ?? 'TIMEOUT'}ms, badge "${badgeAtDone}"${away.size ? `, away ${[...away]}` : ''}${round.notDoneAtDeadline.length ? `, NOT DONE ${round.notDoneAtDeadline}` : ''}`);
      if (rn % 5 === 0) writeFileSync(`${OUT}/report.json`, JSON.stringify(M, null, 1));

      // ---- break ----
      if (rn === R.breakAfter && rn < T) {
        log(`BREAK ${CFG.breakMin} min after team ${rn}`);
        await pendingAcross; pendingAcross = null;
        const sleepers = sims.filter(() => Math.random() < CFG.breakSleepFraction);
        sleepers.forEach((s) => s.disconnect());
        const b1 = bjs[0]; const idBefore = b1.id;
        await b1.page.close();
        await sleep(CFG.breakMin * 60000);
        for (const s of sleepers) { await s.rejoin(); await sleep(50); }
        const s0 = Date.now();
        await b1.open();
        const backIn = await b1.waitTeam(team, 30000);
        const idAfter = await b1.judgeId();
        check('S05', 'Tab closed during the break and the link reopened: judge is back in without typing the name, same judge record',
          backIn !== null && idAfter === idBefore && (await b1.page.locator('#judgeName').count()) === 0,
          { sameJudgeId: idAfter === idBefore, backOnTeamMs: backIn !== null ? Date.now() - s0 : null, simulatedJudgesThatSlept: sleepers.length,
            hostStillOnTeam: await host.teamText() });
      }
      if (rn === R.burst) {
        check('S06', `Burst: all ${CFG.judges} judges answer at the same moment`, round.completeMs !== null, { allAnswersInMs: round.completeMs, writesInBurst: CFG.judges * CFG.qCount });
      }
    }
    await pendingAcross;

    // ---- P5 end ----
    await waitFor(async () => { for (const s of sims) await s.flush(); return sims.every((s) => s.queue.length === 0); }, 60000, 1000);
    const dialogsBefore = M.host.dialogs.length;
    const endAt = Date.now();
    await host.page.locator('.btn-group button.btn-danger', { hasText: 'إنهاء' }).click();
    const onResults = await waitFor(async () => host.page.url().includes('/results'), 60000, 200);
    const endDialogs = M.host.dialogs.slice(dialogsBefore).map((d) => `${d.type}: ${d.message.replace(/\s+/g, ' ')}`);
    const judgesEnded = await waitFor(async () => (await Promise.all(bjs.map((b) => b.page.locator('h3:has-text("انتهت جلسة التحكيم")').count()))).every((n) => n > 0), 30000, 200);
    const simsEnded = await waitFor(async () => sims.every((s) => s.ended), 30000, 200);
    check('P5', 'Host ends the session: results saved, host lands on results, every judge sees the end screen',
      onResults !== null && judgesEnded !== null && simsEnded !== null && endDialogs.some((d) => d.includes(`${T} فريق`)),
      { hostDialogs: endDialogs, toResultsMs: onResults !== null ? Date.now() - endAt : null, browserJudgesEndedWithinMs: judgesEnded, simulatedEndedWithinMs: simsEnded });

    await host.page.waitForLoadState('networkidle').catch(() => {});
    await sleep(3000);
    await host.page.screenshot({ path: `${OUT}/results-page.png`, fullPage: true }).catch(() => {});
    const resultsText = await host.page.locator('body').innerText().catch(() => '');
    writeFileSync(`${OUT}/results-page.txt`, resultsText);

    // ---- P6 integrity ----
    await integrity({ questions, sims, bjs, maxPoints });
    const winners = (M.run.podium || []).map((p) => p.top3[0]?.split(' ')[1] + ' ' + p.top3[0]?.split(' ')[2]);
    check('P6', 'Results page shows every track with its winner', TRACKS.every((tr) => resultsText.includes(tr)) && winners.every((w) => resultsText.includes(w)),
      { tracksShown: TRACKS.filter((tr) => resultsText.includes(tr)).length, winners });
  } finally {
    for (const s of sims) s.disconnect();
    await browser.close().catch(() => {});
    if (!CFG.keep) {
      try {
        M.run.cleanup = await cleanup();
        const after = await fingerprint();
        M.run.fingerprintAfter = after;
        const same = JSON.stringify(after) === JSON.stringify(M.run.fingerprintBefore);
        check('P7', 'Test data removed; the real data in production is byte-for-byte unchanged', same, { deleted: M.run.cleanup, realDataFingerprint: after });
      } catch (e) { check('P7', 'Cleanup', false, String(e.message || e)); }
    } else check('P7', 'Test data kept (--keep)', 'INFO', `node stress/cleanup.mjs ${TAG}`);
    await db.end().catch(() => {});
  }
}

function summary() {
  return {
    finishedAt: new Date().toISOString(), minutes: +((Date.now() - t0) / 60000).toFixed(1),
    checks: { pass: M.checks.filter((c) => c.status === 'PASS').length, fail: M.checks.filter((c) => c.status === 'FAIL').length },
    teamChange: {
      hostClickToHostScreenMs: stats(M.host.clickToHostMs),
      hostClickToBrowserJudgeScreenMs: stats(M.browser.deliveryMs),
      simulatedFirstPath: M.sim.firstPath,
      simulatedMs: { broadcast: stats(M.sim.delivery.broadcast), dbEvent: stats(M.sim.delivery.dbEvent), poll: stats(M.sim.delivery.poll) },
    },
    roundCompleteMs: stats(M.rounds.filter((r) => r.completeMs !== null).map((r) => r.completeMs)),
    roundsNotCompleteAtDeadline: M.rounds.filter((r) => r.completeMs === null).map((r) => ({ round: r.round, missing: r.notDoneAtDeadline })),
    answers: { simulatedWritten: M.sim.written, simulatedFailed: M.sim.failed, queuedOffline: M.sim.queuedOffline, replayedAfterOffline: M.sim.replayed,
               simulatedUpsertMs: stats(M.sim.answerMs), browserUpsertMs: stats(M.browser.answerPostMs) },
    host: { leaderboardRpcMs: stats(M.host.rpc.leaderboard), progressRpcMs: stats(M.host.rpc.progress), teamAnswersMs: stats(M.host.rpc.teamAnswers),
            badgeLagMs: stats(M.host.badgeLagMs), requests: M.host.requests, dialogs: M.host.dialogs.length, consoleErrors: M.host.consoleErrors.length, consoleErrorsWhileOnline: M.host.consoleErrors.filter((c) => !c.offline).length },
    browser: { pageLoadMs: stats(M.browser.pageLoadMs), joinMs: stats(M.browser.joinMs), requests: M.browser.requests,
               failedRequestsWhileOnline: M.browser.failedRequests.length, consoleErrors: M.browser.consoleErrors.length, consoleErrorsWhileOnline: M.browser.consoleErrors.filter((c) => c.offline === false).length, pageErrors: M.browser.pageErrors.length },
    simulated: { socketKills: M.sim.socketKills, socketRecoveredMs: stats(M.sim.socketRecoveredMs), reloads: M.sim.reloads, reconnects: M.sim.reconnects,
                 requestsPerJudgePerMin: +(M.sim.requests / Math.max(1, CFG.simJudges) / ((Date.now() - t0) / 60000)).toFixed(1) },
    errors: M.errors.length,
  };
}

process.on('unhandledRejection', (e) => recordError('unhandledRejection', e));
process.on('SIGINT', () => { M.summary = summary(); writeFileSync(`${OUT}/report.json`, JSON.stringify(M, null, 1)); console.log(`\nInterrupted. Cleanup: node stress/cleanup.mjs ${TAG}`); process.exit(130); });
main()
  .catch((e) => { recordError('main', e); check('MAIN', 'Run finished', false, String(e.stack || e).slice(0, 400)); })
  .finally(() => {
    M.summary = summary();
    writeFileSync(`${OUT}/report.json`, JSON.stringify(M, null, 1));
    console.log('\n' + '='.repeat(80) + '\nSUMMARY\n' + JSON.stringify(M.summary, null, 2));
    console.log(`\nReport: ${OUT}/report.json  screenshots: ${OUT}/`);
    process.exit(M.checks.some((c) => c.status === 'FAIL') ? 2 : 0);
  });

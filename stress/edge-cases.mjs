/**
 * Edge cases on the LIVE judge page in WebKit (the iPad Safari engine), each
 * checked against the production database:
 *
 *   E1  a judge changes an answer while the previous one is still being sent
 *       (slow venue Wi-Fi: every answer takes 1.5 s to be confirmed)
 *   E2  same, with another question answered in between
 *   E3  two judges type the same name
 *   E4  the page is reloaded with no internet while answers are waiting
 *   E5  answers that reach the server after the host ended the session
 *   E6  an iPad is locked while the host moves to the next team (Chromium page with
 *       all JavaScript paused, socket left half-open, Safari's hidden/visible events,
 *       Wi-Fi takes 2 s to rejoin on unlock)
 *   E7  same, but frozen silently: no events, network never drops
 *
 * The host is played from Node (database update + the same broadcast the
 * control page sends). Everything is tagged LT<runid> and removed at the end.
 *
 *   PW_DIR=<folder with playwright 1.61> node stress/edge-cases.mjs
 */
import { createRequire } from 'node:module';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const req = createRequire(process.env.PW_DIR ? `${process.env.PW_DIR}/package.json` : import.meta.url);
const { webkit, chromium, devices } = req('playwright');
const ONLY = (() => { const i = process.argv.indexOf('--only'); return i >= 0 ? new Set(process.argv[i + 1].split(',')) : null; })();
const want = (id) => !ONLY || ONLY.has(id);
try { process.loadEnvFile('.env.local'); } catch { /* exported env */ }
const BASE = (process.env.BASE_URL || 'https://miahjudgesystem.vercel.app').replace(/\/$/, '');
const RUN_ID = new Date().toISOString().replace(/[-:T.]/g, '').slice(2, 12);
const TAG = `LT${RUN_ID}`; const SID = `lt${RUN_ID.slice(-6)}`;
const OUT = `stress/results/edge-${RUN_ID}`; mkdirSync(OUT, { recursive: true });
const CRITERIA = [['وضوح المشكلة وأهميتها', 'المشكلة', 20], ['جودة الحل المقترح وفاعليته', 'الحل', 25], ['الأثر على استدامة المياه', 'الأثر', 25], ['قابلية التطبيق والتوسع', 'التطبيق', 15], ['جودة العرض والفريق', 'العرض', 15]];
const CHOICES = ['ممتاز', 'جيد جدا', 'جيد', 'مقبول', 'ضعيف'];
const TEAMS = Array.from({ length: 12 }, (_, i) => `فريق ${String(i + 1).padStart(2, '0')}`);
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
const R = { run: { tag: TAG, sessionId: SID, base: BASE, startedAt: new Date().toISOString() }, cases: [] };
const result = (id, title, ok, details) => { R.cases.push({ id, title, status: ok ? 'PASS' : 'FAIL', details }); log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title} :: ${JSON.stringify(details)}`); };
const waitFor = async (fn, timeout = 20000, step = 100) => { const s = Date.now(); while (Date.now() - s < timeout) { if (await fn().catch(() => false)) return Date.now() - s; await sleep(step); } return null; };

const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const q = async (sql, p) => (await db.query(sql, p)).rows;
const sb = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, { auth: { persistSession: false } });
let QIDS = []; let hostCh;

async function setTeam(team, status = 'active') {
  if (status === 'completed') await q('select finish_session($1)', [SID]);
  else await q('update sessions set current_team_id=$1, current_team_index=$2, updated_at=now() where session_id=$3', [team, TEAMS.indexOf(team), SID]);
  await hostCh.send({ type: 'broadcast', event: 'team-change', payload: { currentTeam: team, status, sentAt: Date.now() } });
}
const stored = async (judgeId, team, qi) => (await q('select answer from answers where session_id=$1 and team_id=$2 and judge_id=$3 and question_id=$4', [SID, team, judgeId, QIDS[qi]]))[0]?.answer ?? null;

const DEVICE = (() => { const { defaultBrowserType, ...d } = devices['iPad Pro 11']; return d; })();
class Ipad {
  constructor(browser, name, { slowAnswerMs = 0 } = {}) { Object.assign(this, { browser, name, slowAnswerMs }); this.offline = false; this.sockets = new Set(); this.dialogs = []; }
  async open() {
    this.ctx = await this.browser.newContext({ ...DEVICE, locale: 'ar-SA', timezoneId: 'Asia/Riyadh' });
    await this.ctx.routeWebSocket(/supabase\.co\/realtime/, (ws) => {
      if (this.offline) { ws.close({ code: 4000, reason: 'offline' }); return; }
      const server = ws.connectToServer(); const rec = { ws, zombie: false }; this.sockets.add(rec);
      ws.onMessage((m) => { if (!rec.zombie) server.send(m); }); server.onMessage((m) => { if (!rec.zombie) ws.send(m); });
      ws.onClose(() => { this.sockets.delete(rec); try { server.close(); } catch { /* gone */ } try { ws.close(); } catch { /* done */ } }); server.onClose(() => { if (rec.zombie) return; this.sockets.delete(rec); try { ws.close(); } catch { /* gone */ } });
    });
    if (this.slowAnswerMs) {
      // slow Wi-Fi: the answer reaches the server at once, the confirmation comes back late
      await this.ctx.route(/\/rest\/v1\/answers/, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        const resp = await route.fetch(); await sleep(this.slowAnswerMs); await route.fulfill({ response: resp });
      });
    }
    this.page = await this.ctx.newPage();
    this.page.on('dialog', (d) => { this.dialogs.push(d.message()); d.accept().catch(() => {}); });
    await this.page.goto(`${BASE}/judge/${SID}`, { waitUntil: 'load' });
  }
  async join() {
    await this.page.locator('#judgeName').waitFor({ timeout: 30000 });
    await this.page.fill('#judgeName', this.name);
    await sleep(600);
    this.warning = await this.page.locator('.alert-warning').textContent({ timeout: 1500 }).catch(() => null);
    await this.page.click('button:has-text("انضمام للجلسة")');
    await this.page.locator('.judge-team-banner').waitFor({ timeout: 30000 });
    this.id = await this.page.evaluate((sid) => JSON.parse(localStorage.getItem(`judge_${sid}`)).id, SID);
  }
  async waitTeam(team) { return waitFor(async () => (await this.page.locator('.judge-team-banner .team-name').textContent({ timeout: 1000 })).trim() === team && (await this.page.locator('.question-block').count()) > 0, 30000, 50); }
  async tap(qi, ci) { await this.page.locator('.question-block').nth(qi).locator('.answer-btn').nth(ci).click({ timeout: 10000 }); }
  async selected() { return this.page.$$eval('.question-block', (bs) => bs.map((b) => b.querySelector('.answer-btn.selected div')?.textContent.trim() ?? null)).catch(() => []); }
  async pending() { return this.page.evaluate((p) => { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(p)) return JSON.parse(localStorage.getItem(k)).length; } return 0; }, `answerQueue_${SID}_`).catch(() => -1); }
  async drained(timeout = 30000) { return waitFor(async () => (await this.pending()) === 0, timeout, 200); }
  async goOffline() { this.offline = true; await this.ctx.setOffline(true); for (const rec of [...this.sockets]) if (!rec.zombie) rec.ws.close({ code: 4000, reason: 'network lost' }); }
  async lock(kind) {
    this.kind = kind;
    this.cdp ||= await this.ctx.newCDPSession(this.page);
    if (kind === 'lock') await this.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    for (const rec of this.sockets) rec.zombie = true;
    await this.cdp.send('Debugger.enable'); await this.cdp.send('Debugger.pause');
  }
  async unlock() {
    if (this.kind === 'lock') { this.offline = true; await this.ctx.setOffline(true); }
    await this.cdp.send('Debugger.resume').catch(() => {}); await this.cdp.send('Debugger.disable').catch(() => {});
    const at = Date.now();
    if (this.kind === 'lock') { await this.page.evaluate(() => { delete document.visibilityState; delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); }).catch(() => {}); await sleep(2000); this.offline = false; await this.ctx.setOffline(false); }
    return at;
  }
  async shown() { return (await this.page.locator('.judge-team-banner .team-name').textContent({ timeout: 1000 }).catch(() => ''))?.trim(); }
  async goOnline() { this.offline = false; await this.ctx.setOffline(false); }
}

async function main() {
  await db.connect();
  const { data: bank, error: be } = await sb.rpc('create_question_bank', { p_name: `${TAG} edge cases`, p_questions: CRITERIA.map(([text, section, weight]) => ({ text, section, weight, choices: CHOICES.map((t, i) => ({ text: t, weight: 5 - i })) })) });
  if (be) throw be;
  const qs = await q('select id, text from questions where bank_id=$1', [bank]);
  QIDS = CRITERIA.map(([t]) => qs.find((r) => r.text === t).id);
  await q(`insert into sessions (name, session_id, host_token, status, current_team_index, current_team_id, total_points) values ($1, $2, gen_random_uuid()::text, 'active', 0, null, 100)`, [`${TAG} load test session — حالات خاصة`, SID]);
  await q('insert into session_teams (session_id, name, position) select $1, t, i - 1 from unnest($2::text[]) with ordinality u(t, i)', [SID, TEAMS]);
  await q('insert into session_questions (session_id, question_id, position) select $1, q, i - 1 from unnest($2::uuid[]) with ordinality u(q, i)', [SID, QIDS]);
  hostCh = sb.channel(`session-${SID}`);
  await new Promise((r) => hostCh.subscribe((s) => s === 'SUBSCRIBED' && r()));
  const browser = await webkit.launch({ headless: true });
  R.run.browser = `WebKit ${browser.version()} (Playwright), iPad Pro 11 profile`;
  log(`EDGE CASES ${TAG} session ${SID} on ${BASE} with ${R.run.browser}`);
  try {
    if (want('E1')) {
    // ---------------------------------------------------------------- E1 ----
    const slow = new Ipad(browser, `${TAG} شبكة بطيئة`, { slowAnswerMs: 1500 });
    await slow.open(); await slow.join();
    const fast = new Ipad(browser, `${TAG} شبكة سريعة`);
    await fast.open(); await fast.join();
    const e1 = [];
    for (let rep = 0; rep < 4; rep++) {
      const team = TEAMS[rep];
      await setTeam(team);
      await Promise.all([slow.waitTeam(team), fast.waitTeam(team)]);
      await sleep(2500);       // let the page finish loading this judge's earlier answers
      for (const ipad of [slow, fast]) { await ipad.tap(0, 0); }
      await sleep(400);
      for (const ipad of [slow, fast]) { await ipad.tap(0, 2); }
      await Promise.all([slow.drained(), fast.drained()]);
      await sleep(3000);
      e1.push({ team, slowWifi: { screen: (await slow.selected())[0], database: await stored(slow.id, team, 0) }, fastWifi: { screen: (await fast.selected())[0], database: await stored(fast.id, team, 0) } });
      log(`  ${team}: slow Wi-Fi screen ${e1.at(-1).slowWifi.screen} / db ${e1.at(-1).slowWifi.database}; fast screen ${e1.at(-1).fastWifi.screen} / db ${e1.at(-1).fastWifi.database}`);
    }
    const lostSlow = e1.filter((r) => r.slowWifi.database !== CHOICES[2]).length;
    const lostFast = e1.filter((r) => r.fastWifi.database !== CHOICES[2]).length;
    result('E1', 'Judge changes an answer 0.4 s after the first tap (ممتاز → جيد): the server keeps the new answer', lostSlow === 0 && lostFast === 0,
      { expected: CHOICES[2], slowWifiWrongInDb: `${lostSlow}/${e1.length}`, fastWifiWrongInDb: `${lostFast}/${e1.length}`, rounds: e1 });

    // ---------------------------------------------------------------- E2 ----
    const team2 = TEAMS[4];
    await setTeam(team2); await slow.waitTeam(team2); await sleep(2500);
    await slow.tap(0, 0); await sleep(300); await slow.tap(1, 1); await sleep(300); await slow.tap(0, 3);
    await slow.drained(); await sleep(3000);
    const e2 = { screen: (await slow.selected()).slice(0, 2), database: [await stored(slow.id, team2, 0), await stored(slow.id, team2, 1)], expected: [CHOICES[3], CHOICES[1]] };
    result('E2', 'Q1 ممتاز, Q2 جيد جدا, Q1 changed to مقبول within 0.6 s on slow Wi-Fi: both questions stored as shown', e2.database[0] === CHOICES[3] && e2.database[1] === CHOICES[1], e2);
    await slow.ctx.close(); await fast.ctx.close();
    }
    if (want('E3')) {

    // ---------------------------------------------------------------- E3 ----
    const same = `${TAG} محمد`;
    const a = new Ipad(browser, same); await a.open(); await a.join();
    const b = new Ipad(browser, same); await b.open(); await b.join();
    const team3 = TEAMS[5];
    await setTeam(team3); await Promise.all([a.waitTeam(team3), b.waitTeam(team3)]); await sleep(2500);
    await a.tap(0, 0); await a.drained(); await sleep(1000);
    await b.tap(0, 4); await b.drained(); await sleep(2000);
    const [{ n: rowsSameName }] = await q('select count(*)::int n from judges where session_id=$1 and name=$2', [SID, same]);
    const e3 = { warningShownToSecond: Boolean(b.warning && b.warning.includes('انضم مسبقاً')), warning: b.warning?.trim().slice(0, 80), sameJudgeRecord: a.id === b.id, judgeRowsWithName: rowsSameName,
      firstIpadShows: (await a.selected())[0], secondIpadShows: (await b.selected())[0], database: await stored(a.id, team3, 0) };
    result('E3', 'Two judges type the same name: the second sees a warning; if they continue, both iPads write to ONE judge record', e3.warningShownToSecond, e3);
    await a.ctx.close(); await b.ctx.close();
    }
    if (want('E4')) {

    // ---------------------------------------------------------------- E4 ----
    const c = new Ipad(browser, `${TAG} إعادة تحميل بلا شبكة`); await c.open(); await c.join();
    const team4 = TEAMS[6];
    await setTeam(team4); await c.waitTeam(team4); await sleep(2000);
    await c.tap(0, 1); await c.tap(1, 1); await c.drained();
    await c.goOffline();
    await c.tap(2, 2); await c.tap(3, 3);
    const waiting = await c.pending();
    const reloadErr = await c.page.reload({ timeout: 15000 }).then(() => 'page reloaded', (e) => e.message.split('\n')[0].slice(0, 80));
    await sleep(5000);
    await c.goOnline();
    const s4 = Date.now();
    await c.page.goto(`${BASE}/judge/${SID}`, { waitUntil: 'load' });
    const back = await c.waitTeam(team4);
    const sent = await c.drained(30000);
    const e4 = { waitingBeforeReload: waiting, reloadWhileOffline: reloadErr, backOnTeamWithoutTypingName: back !== null && (await c.page.locator('#judgeName').count()) === 0,
      sentAfterReopenMs: sent !== null ? Date.now() - s4 : null, database: [2, 3].map((qi) => null) };
    e4.database = [await stored(c.id, team4, 2), await stored(c.id, team4, 3)];
    result('E4', 'Page reloaded with no internet while 2 answers wait: after the link is reopened online, the answers are sent', waiting === 2 && e4.backOnTeamWithoutTypingName && e4.database[0] === CHOICES[2] && e4.database[1] === CHOICES[3], e4);
    await c.ctx.close();
    }
    if (want('E6')) {
    // ---------------------------------------------------------------- E6/E7 ----
    const cr = await chromium.launch({ headless: true });
    let ti = 8;
    for (const [id, kind, title] of [['E6', 'lock', 'iPad locked 75 s while the host moves on (JS paused, half-open socket, hidden/visible events, Wi-Fi back after 2 s): new team on unlock'],
                                     ['E7', 'freeze', 'iPad frozen 75 s silently while the host moves on (no events, network up): new team after waking']]) {
      const runs = [];
      for (let rep = 0; rep < 2; rep++) {
        const z = new Ipad(cr, `${TAG} نوم ${kind} ${rep}`); await z.open(); await z.join();
        const teamA = TEAMS[ti++ % 12]; const teamB = TEAMS[ti++ % 12];
        await setTeam(teamA); await z.waitTeam(teamA); await sleep(1500);
        await z.tap(0, 1); await z.drained();
        await z.lock(kind);
        await sleep(10000); await setTeam(teamB); const changedAt = Date.now();
        await sleep(65000);
        const woke = await z.unlock();
        const seen = await waitFor(async () => (await z.shown()) === teamB, 60000, 100);
        const seenMs = seen !== null ? Date.now() - woke : null;
        await sleep(500);
        await z.tap(0, 2); const sent = await z.drained(30000);
        runs.push({ asleepS: Math.round((woke - changedAt) / 1000) + 10, newTeamShownAfterWakeMs: seenMs, answerAfterWakeStored: (await stored(z.id, teamB, 0)) === CHOICES[2] && sent !== null });
        log(`  ${id} run ${rep + 1}: new team after ${seenMs} ms, answer stored ${runs.at(-1).answerAfterWakeStored}`);
        await z.ctx.close();
      }
      result(id, title, runs.every((r) => r.newTeamShownAfterWakeMs !== null && r.answerAfterWakeStored), { runs, note: 'measured from the moment JavaScript resumes' });
    }
    await cr.close();
    }
    if (want('E5')) {

    // ---------------------------------------------------------------- E5 ----
    const d = new Ipad(browser, `${TAG} إجابات بعد الإنهاء`); await d.open(); await d.join();
    const team5 = TEAMS[7];
    await setTeam(team5); await d.waitTeam(team5); await sleep(2000);
    await d.tap(0, 0); await d.tap(1, 0); await d.tap(2, 0); await d.drained();
    await d.goOffline();
    await d.tap(3, 4); await d.tap(4, 4);
    await setTeam(team5, 'completed');
    const [snap] = await q('select total_points::float8 t, answer_count::int n from session_results where session_id=$1 and team_id=$2', [SID, team5]);
    await sleep(5000);
    await d.goOnline();
    const sent5 = await d.drained(40000);
    const endScreen = await waitFor(async () => (await d.page.locator('h3:has-text("انتهت جلسة التحكيم")').count()) > 0, 30000, 300);
    const [after] = await q('select total_points::float8 t, answer_count::int n from session_leaderboard($1) where team_id=$2', [SID, team5]);
    const [snap2] = await q('select total_points::float8 t, answer_count::int n from session_results where session_id=$1 and team_id=$2', [SID, team5]);
    const e5 = { answersBeforeEnd: 3, sentAfterEnd: sent5 !== null ? 2 : 0, judgeSawEndScreen: endScreen !== null,
      savedResultAtEnd: snap, savedResultNow: snap2, liveLeaderboardNow: after, resultsPageUses: 'live leaderboard (session_leaderboard), so it shows the late answers' };
    result('E5', 'Answers sent after «إنهاء» are stored; the saved results snapshot does not include them, the live results page does',
      sent5 !== null && after?.n === 5 && snap2?.n === 3, e5);
    }
  } finally {
    await browser.close().catch(() => {});
    await sb.removeAllChannels();
    const del = {};
    for (const [k, sql, p] of [['answers', 'delete from answers where session_id=$1', [SID]], ['session_results', 'delete from session_results where session_id=$1', [SID]], ['judges', 'delete from judges where session_id=$1', [SID]],
      ['sessions', 'delete from sessions where session_id=$1', [SID]], ['questions', 'delete from questions where bank_id in (select id from question_banks where name like $1)', [`${TAG}%`]], ['question_banks', 'delete from question_banks where name like $1', [`${TAG}%`]]]) del[k] = (await db.query(sql, p)).rowCount;
    R.run.cleanup = del;
    log(`cleanup ${JSON.stringify(del)}`);
    writeFileSync(`${OUT}/report.json`, JSON.stringify(R, null, 1));
    await db.end();
  }
}
main().catch((e) => { log('FATAL', e.stack || e); R.fatal = String(e.stack || e); writeFileSync(`${OUT}/report.json`, JSON.stringify(R, null, 1)); process.exit(1); }).then(() => process.exit(0));

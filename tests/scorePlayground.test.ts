import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  scoreSession, mergeSessions, playgroundJudges, verifyAgainstOfficial, mergeWarnings, round2,
  type PlaygroundSession, type PlaygroundAnswer,
} from '../src/lib/scorePlayground.ts';

// 2 questions worth 60 and 40 points; the answers below carry server-set points.
const Q = ['q1', 'q2'];

function session(id: string, createdAt: string, opts: {
  teams: (string | [string, string])[];
  judges: [string, string][];          // [id, name]
  answers: [string, string, string, number | null][]; // [team, judgeId, question, points]
  questionIds?: string[];
  totalPoints?: number;
}): PlaygroundSession {
  return {
    sessionId: id,
    name: `Session ${id}`,
    createdAt,
    status: 'completed',
    totalPoints: opts.totalPoints ?? 100,
    teams: opts.teams.map((t, i) => (Array.isArray(t) ? { name: t[0], track: t[1], position: i } : { name: t, track: null, position: i })),
    questionIds: opts.questionIds ?? Q,
    judges: opts.judges.map(([id, name]) => ({ id, name })),
    answers: opts.answers.map(([team_id, judge_id, question_id, points]): PlaygroundAnswer => ({ team_id, judge_id, question_id, points })),
  };
}

/** Score as session_leaderboard() computes it, written out by hand per case. */
const byName = (rows: ReturnType<typeof mergeSessions>) => Object.fromEntries(rows.map((t) => [t.name, t]));

test('one session: per question the average of the judges, summed (session_leaderboard formula)', () => {
  const s = session('a', '2026-12-20T08:00:00Z', {
    teams: ['فريق 1', 'فريق 2', 'فريق 3'],
    judges: [['j1', 'محكم أ'], ['j2', 'محكم ب']],
    answers: [
      ['فريق 1', 'j1', 'q1', 60], ['فريق 1', 'j1', 'q2', 40],   // judge A: 100
      ['فريق 1', 'j2', 'q1', 30], ['فريق 1', 'j2', 'q2', 20],   // judge B: 50
      ['فريق 2', 'j1', 'q1', 45],                               // one answer only
      ['فريق غريب', 'j1', 'q1', 60],                            // not a team of the session: ignored
    ],
  });
  const sc = scoreSession(s);
  assert.equal(sc.get('فريق 1')!.score, 75);          // (60+30)/2 + (40+20)/2
  assert.equal(sc.get('فريق 1')!.judgeCount, 2);
  assert.equal(sc.get('فريق 1')!.answerCount, 4);
  assert.equal(sc.get('فريق 2')!.score, 45);
  assert.equal(sc.get('فريق 3')!.score, 0);
  assert.equal(sc.get('فريق 3')!.answerCount, 0);
  assert.equal(sc.has('فريق غريب'), false);
  const judgeA = sc.get('فريق 1')!.judges.find((j) => j.judgeName === 'محكم أ')!;
  assert.deepEqual([judgeA.points, judgeA.answered, judgeA.excluded], [100, 2, false]);
});

test('rounding matches numeric round(x, 2), including thirds and exact halves', () => {
  assert.equal(round2(70.125), 70.13);
  assert.equal(round2(13.333333), 13.33);
  assert.equal(round2(0.005), 0.01);
  const s = session('a', '2026-12-20T08:00:00Z', {
    teams: ['ف'],
    judges: [['j1', 'أ'], ['j2', 'ب'], ['j3', 'ج']],
    answers: [['ف', 'j1', 'q1', 60], ['ف', 'j2', 'q1', 48], ['ف', 'j3', 'q1', 36], ['ف', 'j1', 'q2', 40], ['ف', 'j2', 'q2', 32], ['ف', 'j3', 'q2', 8]],
  });
  assert.equal(scoreSession(s).get('ف')!.score, 74.67); // 48 + 26.666667
});

test('excluding a judge removes their answers from every team; a team only they scored becomes unjudged', () => {
  const s = session('a', '2026-12-20T08:00:00Z', {
    teams: ['فريق 1', 'فريق 2'],
    judges: [['j1', 'محكم أ'], ['j2', 'محكم ب']],
    answers: [
      ['فريق 1', 'j1', 'q1', 60], ['فريق 1', 'j1', 'q2', 40],
      ['فريق 1', 'j2', 'q1', 30], ['فريق 1', 'j2', 'q2', 20],
      ['فريق 2', 'j2', 'q1', 60], ['فريق 2', 'j2', 'q2', 40],
    ],
  });
  const all = byName(mergeSessions([s]));
  assert.equal(all['فريق 1'].totalPoints, 75);
  assert.equal(all['فريق 2'].totalPoints, 100);

  const without = byName(mergeSessions([s], new Set(['محكم ب'])));
  assert.equal(without['فريق 1'].totalPoints, 100);
  assert.equal(without['فريق 1'].judgeCount, 1);
  assert.equal(without['فريق 2'].status, 'unjudged');
  assert.equal(without['فريق 2'].totalPoints, 0);
  // the breakdown still lists the excluded judge, flagged
  const marks = without['فريق 1'].perSession.a.judges;
  assert.deepEqual(marks.map((m) => [m.judgeName, m.excluded]), [['محكم أ', false], ['محكم ب', true]]);
});

test('two days: every team takes its score from the day it was judged; nothing twice; unjudged flagged', () => {
  const teams = ['فريق 1', 'فريق 2', 'فريق 3', 'فريق 4', 'فريق 5'];
  const day1 = session('d1', '2026-12-20T08:00:00Z', {
    teams, judges: [['a1', 'محكم أ'], ['b1', 'محكم ب']],
    answers: [
      ['فريق 1', 'a1', 'q1', 60], ['فريق 1', 'a1', 'q2', 40], ['فريق 1', 'b1', 'q1', 60], ['فريق 1', 'b1', 'q2', 20],
      ['فريق 2', 'a1', 'q1', 30], ['فريق 2', 'a1', 'q2', 40],
    ],
  });
  const day2 = session('d2', '2026-12-21T08:00:00Z', {
    teams, judges: [['a2', 'محكم أ'], ['c2', 'محكم ج']],
    answers: [
      ['فريق 3', 'a2', 'q1', 60], ['فريق 3', 'a2', 'q2', 40], ['فريق 3', 'c2', 'q1', 60], ['فريق 3', 'c2', 'q2', 40],
      ['فريق 4', 'c2', 'q1', 12], ['فريق 4', 'c2', 'q2', 8],
    ],
  });
  // order of the input does not matter: day 1 is the older session
  const m = mergeSessions([day2, day1]);
  const t = byName(m);
  assert.deepEqual(m.map((x) => x.name), ['فريق 3', 'فريق 1', 'فريق 2', 'فريق 4', 'فريق 5']);
  assert.deepEqual([t['فريق 3'].totalPoints, t['فريق 3'].source, t['فريق 3'].status], [100, 'd2', 'single']);
  assert.deepEqual([t['فريق 1'].totalPoints, t['فريق 1'].source], [90, 'd1']);
  assert.deepEqual([t['فريق 2'].totalPoints, t['فريق 2'].source], [70, 'd1']);
  assert.deepEqual([t['فريق 4'].totalPoints, t['فريق 4'].source], [20, 'd2']);
  assert.deepEqual([t['فريق 5'].status, t['فريق 5'].source, t['فريق 5'].totalPoints], ['unjudged', null, 0]);
  assert.deepEqual(m.map((x) => x.overallRank), [1, 2, 3, 4, 5]);
  assert.equal(m.filter((x) => x.status === 'conflict').length, 0);

  // the same judge on both days is one judge; excluding them applies to both days
  const judges = playgroundJudges([day1, day2]);
  const a = judges.find((j) => j.name === 'محكم أ')!;
  assert.deepEqual(a.sessions, ['d1', 'd2']);
  assert.equal(a.teamCount, 3);
  assert.equal(a.answerCount, 6);
  const t2 = byName(mergeSessions([day1, day2], new Set(['محكم أ'])));
  assert.equal(t2['فريق 1'].totalPoints, 80);       // judge B only
  assert.equal(t2['فريق 2'].status, 'unjudged');    // only judge A scored it
  assert.equal(t2['فريق 3'].totalPoints, 100);      // judge C only
});

test('a team judged on both days is a conflict: one day counts (most answers by default, or the admin pick)', () => {
  const teams = ['فريق 1', 'فريق 2'];
  const day1 = session('d1', '2026-12-20T08:00:00Z', {
    teams, judges: [['a1', 'محكم أ'], ['b1', 'محكم ب']],
    answers: [['فريق 1', 'a1', 'q1', 60], ['فريق 1', 'a1', 'q2', 40], ['فريق 1', 'b1', 'q1', 60], ['فريق 1', 'b1', 'q2', 40]],
  });
  const day2 = session('d2', '2026-12-21T08:00:00Z', {
    teams, judges: [['a2', 'محكم أ']],
    answers: [['فريق 1', 'a2', 'q1', 6]], // a stray tap on day 2
  });
  const t = byName(mergeSessions([day1, day2]));
  assert.equal(t['فريق 1'].status, 'conflict');
  assert.deepEqual(t['فريق 1'].judgedIn, ['d1', 'd2']);
  assert.deepEqual([t['فريق 1'].source, t['فريق 1'].chosen, t['فريق 1'].totalPoints], ['d1', false, 100]);

  const picked = byName(mergeSessions([day1, day2], new Set(), { 'فريق 1': 'd2' }));
  assert.deepEqual([picked['فريق 1'].source, picked['فريق 1'].chosen, picked['فريق 1'].totalPoints], ['d2', true, 6]);

  // a pick for a session the team was not judged in is ignored
  const bad = byName(mergeSessions([day1, day2], new Set(), { 'فريق 1': 'nope' }));
  assert.equal(bad['فريق 1'].source, 'd1');

  // equal answers: the earlier day by default
  const tie2 = session('d2', '2026-12-21T08:00:00Z', {
    teams, judges: [['a2', 'محكم أ'], ['c2', 'محكم ج']],
    answers: [['فريق 1', 'a2', 'q1', 0], ['فريق 1', 'a2', 'q2', 0], ['فريق 1', 'c2', 'q1', 0], ['فريق 1', 'c2', 'q2', 0]],
  });
  assert.equal(byName(mergeSessions([tie2, day1]))['فريق 1'].source, 'd1');

  // excluding the only day-2 judge resolves the conflict
  const solved = byName(mergeSessions([day1, day2], new Set(['محكم أ'])));
  assert.deepEqual([solved['فريق 1'].status, solved['فريق 1'].totalPoints], ['single', 100]);
});

test('ties share a place (rank()); track ranks are per track; teams and judges match ignoring spacing and case', () => {
  const day1 = session('d1', '2026-12-20T08:00:00Z', {
    teams: [['Team A', 'مسار 1'], ['فريق ب', 'مسار 1'], ['فريق ج', 'مسار 2']],
    judges: [['x', 'Judge  One']],
    answers: [['Team A', 'x', 'q1', 60], ['فريق ب', 'x', 'q1', 60], ['فريق ج', 'x', 'q1', 30]],
  });
  const day2 = session('d2', '2026-12-21T08:00:00Z', {
    teams: [['team a', 'مسار 1'], ['فريق  د', 'مسار 2']],
    judges: [['y', 'judge one']],
    answers: [['فريق  د', 'y', 'q1', 45]],
  });
  const m = mergeSessions([day1, day2]);
  const t = byName(m);
  assert.equal(m.length, 4); // "Team A" and "team a" are one team
  assert.deepEqual([t['Team A'].overallRank, t['فريق ب'].overallRank, t['فريق  د'].overallRank, t['فريق ج'].overallRank], [1, 1, 3, 4]);
  assert.deepEqual([t['Team A'].trackRank, t['فريق ب'].trackRank, t['فريق  د'].trackRank, t['فريق ج'].trackRank], [1, 1, 1, 2]);
  assert.equal(playgroundJudges([day1, day2]).length, 1);
  assert.equal(mergeSessions([day1, day2], new Set(['judge one'])).every((x) => x.status === 'unjudged'), true);
});

test('the check against the official ranking passes on a match and names every difference', () => {
  const s = session('a', '2026-12-20T08:00:00Z', {
    teams: ['فريق 1', 'فريق 2'],
    judges: [['j1', 'أ']],
    answers: [['فريق 1', 'j1', 'q1', 60], ['فريق 1', 'j1', 'q2', 40]],
  });
  const official = [
    { teamName: 'فريق 1', totalPoints: 100, answerCount: 2, judgeCount: 1 },
    { teamName: 'فريق 2', totalPoints: 0, answerCount: 0, judgeCount: 0 },
  ];
  assert.deepEqual(verifyAgainstOfficial(s, official), { ok: true, issues: [] });
  const off = verifyAgainstOfficial(s, [{ ...official[0], totalPoints: 90, answerCount: 3 }, official[1]]);
  assert.equal(off.ok, false);
  assert.match(off.issues[0], /فريق 1/);
  // an answer missing from what was loaded (e.g. a cut-off page) is caught
  const missing = verifyAgainstOfficial({ ...s, answers: s.answers.slice(1) }, official);
  assert.equal(missing.ok, false);
});

test('merge warnings: different questions, different totals, teams missing from a session', () => {
  const base = { teams: ['فريق 1'], judges: [] as [string, string][], answers: [] };
  const a = session('a', '2026-12-20T08:00:00Z', base);
  assert.deepEqual(mergeWarnings([a]), []);
  assert.deepEqual(mergeWarnings([a, session('b', '2026-12-21T08:00:00Z', base)]), []);
  const w = mergeWarnings([a, session('b', '2026-12-21T08:00:00Z', { ...base, teams: ['فريق 1', 'فريق 2'], questionIds: ['q9'], totalPoints: 50 })]);
  assert.equal(w.length, 3);
});

test('the playground only reads: no write calls in its data file or page', () => {
  // The data file is the only one that talks to the database: selects only,
  // plus the existing read-only getAllSessions / getLeaderboard
  const data = readFileSync('src/lib/playgroundData.ts', 'utf8');
  assert.doesNotMatch(data, /\.(insert|update|upsert|delete)\s*\(/);
  assert.doesNotMatch(data, /\.rpc\s*\(/);
  assert.match(data, /import \{ getAllSessions, getLeaderboard \} from '\.\/supabaseService'/);
  assert.equal((data.match(/supabase\.from\(/g) ?? []).length, (data.match(/\.select\(/g) ?? []).length, 'every query is a select');
  // The scoring file has no database access at all
  assert.doesNotMatch(readFileSync('src/lib/scorePlayground.ts', 'utf8'), /^import .*supabase/im);
  // The page cannot reach the database except through the data file
  const page = readFileSync('src/pages/ScorePlaygroundPage.tsx', 'utf8');
  assert.doesNotMatch(page, /from '\.\.\/lib\/supabase(Service)?'/);
  assert.doesNotMatch(page, /localStorage\.setItem/);
});

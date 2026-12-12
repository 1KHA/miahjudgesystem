/**
 * Score playground: recompute session results in the browser, read-only.
 *
 * Mirrors session_leaderboard() in supabase-schema.sql exactly:
 *   - a team's score = per question, the average `points` of the judges who
 *     answered it, summed over the questions, rounded to 2 decimals;
 *   - only teams listed in the session (session_teams) are ranked;
 *   - rank(): tied teams share a place; track rank is per track.
 *
 * On top of that, two "what if" tools that never touch the database:
 *   - exclude judges (matched by name across sessions) from every team;
 *   - merge sessions (teams matched by name): each team takes its score from
 *     the one session where it was judged. A team judged in more than one
 *     session is a conflict; one session still counts (the admin's choice,
 *     by default the one with the most answers).
 *
 * Pure functions only: no Supabase here, so everything is unit-tested.
 */
import { nameKey } from './teamImport.ts';

export interface PlaygroundAnswer {
  team_id: string;
  judge_id: string;
  question_id: string;
  /** Set by the server (answers_set_points); null never happens in practice */
  points: number | null;
}

export interface PlaygroundSession {
  sessionId: string;
  name: string;
  createdAt: string | null;
  status: string;
  totalPoints: number;
  /** Ordered by position */
  teams: { name: string; track: string | null; position: number }[];
  questionIds: string[];
  judges: { id: string; name: string }[];
  answers: PlaygroundAnswer[];
}

/** One judge's marks for one team in one session (for the breakdown). */
export interface JudgeMarks {
  judgeKey: string;
  judgeName: string;
  /** Sum of the judge's points for this team: their own score out of the session total */
  points: number;
  answered: number;
  excluded: boolean;
}

export interface SessionTeamScore {
  sessionId: string;
  /** Rounded to 2 decimals, like session_leaderboard */
  score: number;
  answerCount: number;
  judgeCount: number;
  /** Every judge who answered, excluded ones included (flagged) */
  judges: JudgeMarks[];
}

export type TeamStatus = 'single' | 'conflict' | 'unjudged';

export interface MergedTeam {
  key: string;
  name: string;
  track: string | null;
  /** Order for ties: first selected session's team order, then later sessions' */
  position: number;
  status: TeamStatus;
  /** Sessions in which included judges scored this team */
  judgedIn: string[];
  /** The session whose score counts; null when unjudged */
  source: string | null;
  /** true when the admin picked the source of a conflict */
  chosen: boolean;
  /** Score in every selected session that lists the team */
  perSession: Record<string, SessionTeamScore>;
  totalPoints: number;
  answerCount: number;
  judgeCount: number;
  overallRank: number;
  trackRank: number;
}

export interface PlaygroundJudge {
  key: string;
  name: string;
  /** Selected sessions this judge joined */
  sessions: string[];
  answerCount: number;
  /** (session, team) pairs the judge answered at least one question for */
  teamCount: number;
  /** Average of the judge's own totals over the teams they fully scored; null if none */
  averageGiven: number | null;
}

export interface OfficialEntry {
  teamName: string;
  totalPoints: number;
  answerCount: number;
  judgeCount: number;
}

export interface Verification {
  ok: boolean;
  /** Human-readable differences (empty when ok) */
  issues: string[];
}

const MICRO = 1_000_000;

/** Same rounding as numeric round(x, 2) for the non-negative scores here. */
export function round2(x: number): number {
  return Math.round(x * 100 + 1e-7) / 100;
}

/** Key used to match a judge across sessions (spacing / Latin case ignored). */
export const judgeKeyOf = (name: string) => nameKey(name);
/** Key used to match a team across sessions. */
export const teamKeyOf = (name: string) => nameKey(name);

function judgeLookup(session: PlaygroundSession) {
  const byId = new Map(session.judges.map((j) => [j.id, j.name]));
  return (judgeId: string) => {
    const name = byId.get(judgeId);
    return name === undefined
      ? { key: `id:${judgeId}`, name: 'محكم غير معروف' }
      : { key: judgeKeyOf(name), name };
  };
}

/**
 * Score of every team listed in one session, without the excluded judges.
 * Keyed by the exact team name (as answers.team_id stores it).
 */
export function scoreSession(session: PlaygroundSession, excluded: ReadonlySet<string> = new Set()): Map<string, SessionTeamScore> {
  const judgeOf = judgeLookup(session);
  type Acc = {
    perQuestion: Map<string, { sum: number; n: number }>;
    answers: number;
    judgeIds: Set<string>;
    marks: Map<string, JudgeMarks>;
  };
  const acc = new Map<string, Acc>();
  for (const t of session.teams) {
    acc.set(t.name, { perQuestion: new Map(), answers: 0, judgeIds: new Set(), marks: new Map() });
  }

  for (const a of session.answers) {
    const team = acc.get(a.team_id);
    if (!team) continue; // not a team of this session: session_leaderboard ignores it too
    const judge = judgeOf(a.judge_id);
    const isExcluded = excluded.has(judge.key);
    const micro = a.points === null || a.points === undefined ? null : Math.round(Number(a.points) * MICRO);

    const m = team.marks.get(judge.key) ?? { judgeKey: judge.key, judgeName: judge.name, points: 0, answered: 0, excluded: isExcluded };
    m.answered += 1;
    if (micro !== null) m.points += micro;
    team.marks.set(judge.key, m);

    if (isExcluded) continue;
    team.answers += 1;
    team.judgeIds.add(a.judge_id);
    if (micro === null) continue; // avg() skips nulls, count(*) does not
    const q = team.perQuestion.get(a.question_id) ?? { sum: 0, n: 0 };
    q.sum += micro;
    q.n += 1;
    team.perQuestion.set(a.question_id, q);
  }

  const out = new Map<string, SessionTeamScore>();
  for (const [name, t] of acc) {
    let micro = 0;
    for (const q of t.perQuestion.values()) micro += q.sum / q.n;
    out.set(name, {
      sessionId: session.sessionId,
      score: round2(micro / MICRO),
      answerCount: t.answers,
      judgeCount: t.judgeIds.size,
      judges: [...t.marks.values()]
        .map((m) => ({ ...m, points: round2(m.points / MICRO) }))
        .sort((x, y) => y.points - x.points || x.judgeName.localeCompare(y.judgeName, 'ar')),
    });
  }
  return out;
}

/** rank(): 1 + number of entries with a strictly higher total. */
function rankBy<T>(items: T[], score: (t: T) => number): Map<T, number> {
  const ranks = new Map<T, number>();
  for (const t of items) ranks.set(t, 1 + items.filter((o) => score(o) > score(t)).length);
  return ranks;
}

/** Sessions oldest first: the merge order (day 1 before day 2). */
export function sortSessions(sessions: PlaygroundSession[]): PlaygroundSession[] {
  return [...sessions].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.sessionId.localeCompare(b.sessionId));
}

/**
 * Merge one or more sessions into one ranking.
 * @param choices teamKey -> sessionId, the admin's pick for conflicts
 */
export function mergeSessions(
  sessionsIn: PlaygroundSession[],
  excluded: ReadonlySet<string> = new Set(),
  choices: Readonly<Record<string, string>> = {},
): MergedTeam[] {
  const sessions = sortSessions(sessionsIn);
  const scores = new Map(sessions.map((s) => [s.sessionId, scoreSession(s, excluded)]));

  // Union of the teams, in order of first appearance
  type Base = { key: string; name: string; position: number; listings: { sessionId: string; name: string; track: string | null }[] };
  const teams = new Map<string, Base>();
  for (const s of sessions) {
    for (const t of [...s.teams].sort((a, b) => a.position - b.position)) {
      const key = teamKeyOf(t.name);
      let base = teams.get(key);
      if (!base) { base = { key, name: t.name, position: teams.size, listings: [] }; teams.set(key, base); }
      if (!base.listings.some((l) => l.sessionId === s.sessionId)) base.listings.push({ sessionId: s.sessionId, name: t.name, track: t.track ?? null });
    }
  }

  const merged: MergedTeam[] = [];
  for (const base of teams.values()) {
    const perSession: Record<string, SessionTeamScore> = {};
    for (const l of base.listings) {
      const sc = scores.get(l.sessionId)!.get(l.name);
      if (sc) perSession[l.sessionId] = sc;
    }
    const judgedIn = base.listings.map((l) => l.sessionId).filter((sid) => (perSession[sid]?.answerCount ?? 0) > 0);

    let source: string | null = null;
    let chosen = false;
    if (judgedIn.length === 1) source = judgedIn[0];
    else if (judgedIn.length > 1) {
      const pick = choices[base.key];
      if (pick && judgedIn.includes(pick)) { source = pick; chosen = true; }
      else {
        // Default: the session with the most answers (stray taps lose to real judging); ties -> earliest
        source = judgedIn.reduce((best, sid) => (perSession[sid].answerCount > perSession[best].answerCount ? sid : best));
      }
    }

    const counted = source ? perSession[source] : null;
    const track = (source ? base.listings.find((l) => l.sessionId === source)?.track : null)
      ?? base.listings.find((l) => l.track)?.track ?? null;
    merged.push({
      key: base.key,
      name: base.name,
      track,
      position: base.position,
      status: judgedIn.length === 0 ? 'unjudged' : judgedIn.length === 1 ? 'single' : 'conflict',
      judgedIn,
      source,
      chosen,
      perSession,
      totalPoints: counted?.score ?? 0,
      answerCount: counted?.answerCount ?? 0,
      judgeCount: counted?.judgeCount ?? 0,
      overallRank: 0,
      trackRank: 0,
    });
  }

  const overall = rankBy(merged, (t) => t.totalPoints);
  const byTrack = new Map<string, MergedTeam[]>();
  for (const t of merged) {
    const k = t.track ?? '';
    byTrack.set(k, [...(byTrack.get(k) ?? []), t]);
  }
  const trackRanks = new Map<MergedTeam, number>();
  for (const group of byTrack.values()) for (const [t, r] of rankBy(group, (x) => x.totalPoints)) trackRanks.set(t, r);
  for (const t of merged) { t.overallRank = overall.get(t)!; t.trackRank = trackRanks.get(t)!; }

  return merged.sort((a, b) => b.totalPoints - a.totalPoints || a.position - b.position);
}

/** Judges of the selected sessions, matched by name. */
export function playgroundJudges(sessionsIn: PlaygroundSession[]): PlaygroundJudge[] {
  const sessions = sortSessions(sessionsIn);
  const out = new Map<string, PlaygroundJudge & { totals: number[] }>();
  const entry = (key: string, name: string) => {
    let j = out.get(key);
    if (!j) { j = { key, name, sessions: [], answerCount: 0, teamCount: 0, averageGiven: null, totals: [] }; out.set(key, j); }
    return j;
  };

  for (const s of sessions) {
    for (const j of s.judges) {
      const e = entry(judgeKeyOf(j.name), j.name);
      if (!e.sessions.includes(s.sessionId)) e.sessions.push(s.sessionId);
    }
    const nQuestions = s.questionIds.length;
    for (const team of scoreSession(s).values()) {
      for (const m of team.judges) {
        const e = entry(m.judgeKey, m.judgeName);
        if (!e.sessions.includes(s.sessionId)) e.sessions.push(s.sessionId);
        e.answerCount += m.answered;
        e.teamCount += 1;
        if (nQuestions > 0 && m.answered >= nQuestions) e.totals.push(m.points);
      }
    }
  }

  return [...out.values()]
    .map(({ totals, ...j }) => ({ ...j, averageGiven: totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : null }))
    .sort((a, b) => b.answerCount - a.answerCount || a.name.localeCompare(b.name, 'ar'));
}

/**
 * Checks this page's arithmetic against the server's official ranking
 * (session_leaderboard) for one session, with every judge included.
 * A difference means the data did not load completely: reload.
 */
export function verifyAgainstOfficial(session: PlaygroundSession, official: OfficialEntry[]): Verification {
  const mine = scoreSession(session);
  const issues: string[] = [];
  if (official.length !== mine.size) issues.push(`عدد الفرق ${mine.size} بدلاً من ${official.length}`);
  for (const o of official) {
    const m = mine.get(o.teamName);
    if (!m) { issues.push(`الفريق «${o.teamName}» غير موجود`); continue; }
    if (Math.abs(m.score - o.totalPoints) > 0.0101) issues.push(`«${o.teamName}»: ${m.score.toFixed(2)} بدلاً من ${o.totalPoints.toFixed(2)}`);
    else if (m.answerCount !== o.answerCount) issues.push(`«${o.teamName}»: ${m.answerCount} إجابة بدلاً من ${o.answerCount}`);
    else if (m.judgeCount !== o.judgeCount) issues.push(`«${o.teamName}»: ${m.judgeCount} محكم بدلاً من ${o.judgeCount}`);
  }
  return { ok: issues.length === 0, issues };
}

/** Things that make a merge misleading, in plain words. */
export function mergeWarnings(sessionsIn: PlaygroundSession[]): string[] {
  const sessions = sortSessions(sessionsIn);
  if (sessions.length < 2) return [];
  const out: string[] = [];
  if (new Set(sessions.map((s) => s.totalPoints)).size > 1) {
    out.push('الجلسات المختارة ليست من نفس الدرجة الكاملة، فالدرجات غير قابلة للمقارنة مباشرة.');
  }
  const qKey = (s: PlaygroundSession) => [...s.questionIds].sort().join(',');
  if (new Set(sessions.map(qKey)).size > 1) {
    out.push('الجلسات المختارة لا تستخدم نفس الأسئلة، فكل فريق يُقيَّم بمعايير جلسته.');
  }
  const keys = sessions.map((s) => new Set(s.teams.map((t) => teamKeyOf(t.name))));
  const all = new Set(keys.flatMap((k) => [...k]));
  const partial = [...all].filter((k) => keys.some((ks) => !ks.has(k))).length;
  if (partial > 0) out.push(`${partial} فريق غير موجود في كل الجلسات المختارة (يُطابَق الفريق بالاسم).`);
  return out;
}

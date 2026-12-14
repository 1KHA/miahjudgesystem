/**
 * Public results from the other مياهثون platform (3rd.miyahthon.com), read-only,
 * and the weighted merge used only by the score playground.
 *
 * Two public GET endpoints return team name + score, no personal data:
 *   - /api/public/results/votes    audience vote score, out of `maxScore` (5)
 *   - /api/public/results/ratings  advisors' final score, out of `maxScore` (35)
 *
 * The playground combines three sources into one final score out of 100:
 *   audience votes 5% + advisors 35% + this platform's judging 60%.
 * Each source contributes (its score ÷ its max) × its weight. A team with no
 * match (or not rated yet) simply contributes 0 for that source and is flagged.
 *
 * Nothing here writes anything: fetch is GET only, and the combine function is
 * pure (unit-tested). Weights live here and change nothing on other pages.
 */
import { nameKey } from './teamImport.ts';
import { round2, type MergedTeam } from './scorePlayground.ts';

export const PUBLIC_RESULTS_BASE = 'https://3rd.miyahthon.com';

export type PublicKind = 'votes' | 'ratings';

export interface PublicResultEntry {
  teamName: string;
  /** null = team exists but not rated yet (ratings endpoint only) */
  score: number | null;
}

export interface PublicResults {
  kind: PublicKind;
  maxScore: number;
  generatedAt: string | null;
  /** votes endpoint only */
  votingEnd?: string | null;
  count: number;
  teams: PublicResultEntry[];
}

export interface Weights {
  /** this platform's judging */
  platform: number;
  /** audience votes */
  votes: number;
  /** advisors' rating */
  ratings: number;
}

/** 5% audience votes + 35% advisors + 60% judging = 100%. Playground only. */
export const PLAYGROUND_WEIGHTS: Weights = { platform: 60, votes: 5, ratings: 35 };

const ENDPOINT: Record<PublicKind, string> = {
  votes: '/api/public/results/votes',
  ratings: '/api/public/results/ratings',
};

const STATUS_MESSAGE: Record<number, string> = {
  401: 'غير مصرح — مفتاح API مطلوب',
  404: 'الإعدادات في المنصة الأخرى بلا مرحلة محددة',
  423: 'التصويت ما زال مفتوحاً؛ تُنشر نتائجه بعد إغلاقه',
  500: 'خطأ في خادم المنصة الأخرى',
};

const KIND_LABEL: Record<PublicKind, string> = {
  votes: 'تصويت الجمهور',
  ratings: 'تقييم المستشارين',
};

export const kindLabel = (k: PublicKind) => KIND_LABEL[k];

/**
 * Read one public endpoint. GET only, no credentials, no personal data sent.
 * Throws an Error with an Arabic message on any non-OK / malformed response.
 */
export async function fetchPublicResults(
  kind: PublicKind,
  opts: { base?: string; apiKey?: string; signal?: AbortSignal } = {},
): Promise<PublicResults> {
  const base = (opts.base ?? PUBLIC_RESULTS_BASE).replace(/\/$/, '');
  const headers: Record<string, string> = {};
  if (opts.apiKey) headers['x-api-key'] = opts.apiKey;

  let res: Response;
  try {
    res = await fetch(`${base}${ENDPOINT[kind]}`, {
      method: 'GET',
      headers,
      credentials: 'omit',
      signal: opts.signal ?? AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error(`تعذر الوصول إلى ${KIND_LABEL[kind]} (تحقق من الاتصال)`);
  }

  if (!res.ok) {
    let serverMsg = '';
    try { serverMsg = (await res.json())?.error ?? ''; } catch { /* non-json */ }
    throw new Error(`${KIND_LABEL[kind]}: ${serverMsg || STATUS_MESSAGE[res.status] || `خطأ ${res.status}`}`);
  }

  let body: unknown;
  try { body = await res.json(); } catch { throw new Error(`${KIND_LABEL[kind]}: استجابة غير صالحة`); }
  return parsePublicResults(kind, body);
}

/** Validate/normalise the JSON body of a public endpoint. */
export function parsePublicResults(kind: PublicKind, body: unknown): PublicResults {
  const o = (body ?? {}) as Record<string, unknown>;
  const teamsRaw = o.teams;
  if (!Array.isArray(teamsRaw)) throw new Error(`${KIND_LABEL[kind]}: لا توجد فرق في الاستجابة`);
  const maxScore = Number(o.maxScore);
  const teams: PublicResultEntry[] = teamsRaw.map((t) => {
    const r = (t ?? {}) as Record<string, unknown>;
    const score = r.score === null || r.score === undefined ? null : Number(r.score);
    return { teamName: String(r.teamName ?? ''), score: score === null || Number.isNaN(score) ? null : score };
  });
  return {
    kind,
    maxScore: Number.isFinite(maxScore) && maxScore > 0 ? maxScore : (kind === 'votes' ? 5 : 35),
    generatedAt: typeof o.generatedAt === 'string' ? o.generatedAt : null,
    votingEnd: typeof o.votingEnd === 'string' ? o.votingEnd : null,
    count: Number.isFinite(Number(o.count)) ? Number(o.count) : teams.length,
    teams,
  };
}

/** Leading team number, e.g. "17 - ريّان" -> "17". null when there is none. */
export function teamNumberOf(name: string): string | null {
  const m = /^\s*(\d+)\s*[-–—]/.exec(name);
  return m ? m[1] : null;
}

/** Look up a public entry for a platform team: by normalised name, then by number. */
function indexOf(results: PublicResults | null) {
  const byKey = new Map<string, PublicResultEntry>();
  const byNum = new Map<string, PublicResultEntry>();
  if (results) {
    for (const t of results.teams) {
      byKey.set(nameKey(t.teamName), t);
      const n = teamNumberOf(t.teamName);
      if (n !== null && !byNum.has(n)) byNum.set(n, t);
    }
  }
  return (name: string): PublicResultEntry | null => {
    const direct = byKey.get(nameKey(name));
    if (direct) return direct;
    const n = teamNumberOf(name);
    return n !== null ? byNum.get(n) ?? null : null;
  };
}

export interface WeightedComponent {
  /** raw score from the source (platform points, or the public score) */
  score: number | null;
  max: number;
  weight: number;
  /** points this source contributes: (score ÷ max) × weight, rounded */
  weighted: number;
  /** source has a usable score for this team */
  present: boolean;
}

export interface WeightedTeam {
  key: string;
  name: string;
  track: string | null;
  position: number;
  platform: WeightedComponent;
  votes: WeightedComponent;
  ratings: WeightedComponent;
  /** platform.weighted + votes.weighted + ratings.weighted, out of 100 */
  finalScore: number;
  /** public sources with no match / not rated yet */
  missing: PublicKind[];
  overallRank: number;
  trackRank: number;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

function component(score: number | null, max: number, weight: number): WeightedComponent {
  const present = score !== null && Number.isFinite(score) && max > 0;
  return { score, max, weight, present, weighted: present ? round2(clamp01(score! / max) * weight) : 0 };
}

/** rank(): 1 + number of teams with a strictly higher final score. */
function ranks(teams: WeightedTeam[], group?: (t: WeightedTeam) => string) {
  const key = group ?? (() => '');
  const buckets = new Map<string, WeightedTeam[]>();
  for (const t of teams) buckets.set(key(t), [...(buckets.get(key(t)) ?? []), t]);
  const out = new Map<WeightedTeam, number>();
  for (const b of buckets.values()) for (const t of b) out.set(t, 1 + b.filter((o) => o.finalScore > t.finalScore).length);
  return out;
}

/**
 * Combine the platform's merged ranking with the two public sources, by weight.
 * Pure: `sessions` is only used to read each team's source-session full score.
 */
export function weightedRanking(
  merged: MergedTeam[],
  sessions: { sessionId: string; totalPoints: number }[],
  votes: PublicResults | null,
  ratings: PublicResults | null,
  weights: Weights = PLAYGROUND_WEIGHTS,
): WeightedTeam[] {
  const totalBySession = new Map(sessions.map((s) => [s.sessionId, s.totalPoints]));
  const fallbackMax = Math.max(100, ...sessions.map((s) => s.totalPoints || 0));
  const voteOf = indexOf(votes);
  const ratingOf = indexOf(ratings);

  const out: WeightedTeam[] = merged.map((t) => {
    const platformMax = (t.source ? totalBySession.get(t.source) : undefined) ?? fallbackMax;
    const judged = t.status !== 'unjudged';
    const platform = component(judged ? t.totalPoints : null, platformMax, weights.platform);

    const v = voteOf(t.name);
    const r = ratingOf(t.name);
    const votesC = component(votes && v ? v.score : null, votes?.maxScore ?? 5, weights.votes);
    const ratingsC = component(ratings && r ? r.score : null, ratings?.maxScore ?? 35, weights.ratings);

    const missing: PublicKind[] = [];
    if (votes && !votesC.present) missing.push('votes');
    if (ratings && !ratingsC.present) missing.push('ratings');

    return {
      key: t.key,
      name: t.name,
      track: t.track,
      position: t.position,
      platform,
      votes: votesC,
      ratings: ratingsC,
      finalScore: round2(platform.weighted + votesC.weighted + ratingsC.weighted),
      missing,
      overallRank: 0,
      trackRank: 0,
    };
  });

  const overall = ranks(out);
  const perTrack = ranks(out, (t) => t.track ?? '');
  for (const t of out) { t.overallRank = overall.get(t)!; t.trackRank = perTrack.get(t)!; }

  return out.sort((a, b) => b.finalScore - a.finalScore || a.position - b.position);
}

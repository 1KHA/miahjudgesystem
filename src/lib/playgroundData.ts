/**
 * Data for the score playground. READ-ONLY by design: this file only runs
 * select queries (plus the existing read-only leaderboard function through
 * getLeaderboard). Nothing here writes to the database; a unit test checks
 * that no write call ever appears in this file or the playground page.
 */
import { supabase } from './supabase';
import { getAllSessions, getLeaderboard } from './supabaseService';
import type { PlaygroundAnswer, PlaygroundSession, OfficialEntry } from './scorePlayground';
import type { SessionSummary } from '../types';

export { getAllSessions };

const PAGE = 1000;

/**
 * Reads every row of a query, page by page, until the server returns an empty
 * page. Never stops early because the server caps a page below PAGE rows.
 */
async function readAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < 1_000_000;) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw error;
    const rows = data ?? [];
    if (rows.length === 0) break;
    out.push(...rows);
    from += rows.length;
  }
  return out;
}

export interface LoadedSession {
  session: PlaygroundSession;
  /** The server's own ranking, to check this page's arithmetic against */
  official: OfficialEntry[];
}

/** Everything the playground needs for one session, read in parallel. */
export async function loadPlaygroundSession(summary: SessionSummary): Promise<LoadedSession> {
  const sid = summary.session_id;
  const [teams, questions, judges, answers, official] = await Promise.all([
    readAll<{ name: string; track: string | null; position: number }>((from, to) =>
      supabase.from('session_teams').select('name, track, position').eq('session_id', sid)
        .order('position').order('name').range(from, to)),
    readAll<{ question_id: string }>((from, to) =>
      supabase.from('session_questions').select('question_id').eq('session_id', sid)
        .order('position').order('question_id').range(from, to)),
    readAll<{ id: string; name: string }>((from, to) =>
      supabase.from('judges').select('id, name').eq('session_id', sid)
        .order('id').range(from, to)),
    readAll<PlaygroundAnswer & { id: string }>((from, to) =>
      supabase.from('answers').select('id, team_id, judge_id, question_id, points').eq('session_id', sid)
        .order('id').range(from, to)),
    getLeaderboard(sid),
  ]);

  // A row seen twice (the session changed while paging) counts once
  const seen = new Set<string>();
  const uniqueAnswers = answers.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)))
    .map(({ team_id, judge_id, question_id, points }) => ({
      team_id, judge_id, question_id, points: points === null ? null : Number(points),
    }));

  return {
    session: {
      sessionId: sid,
      name: summary.name,
      createdAt: summary.created_at ?? null,
      status: summary.status,
      totalPoints: Number(summary.total_points ?? 100),
      teams: teams.map((t) => ({ name: t.name, track: t.track ?? null, position: t.position })),
      questionIds: questions.map((q) => q.question_id),
      judges,
      answers: uniqueAnswers,
    },
    official: official.map((o) => ({
      teamName: o.teamName, totalPoints: o.totalPoints, answerCount: o.answerCount, judgeCount: o.judgeCount,
    })),
  };
}

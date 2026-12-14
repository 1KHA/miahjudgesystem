import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePublicResults, teamNumberOf, weightedRanking, PLAYGROUND_WEIGHTS,
  type PublicResults,
} from '../src/lib/publicResults.ts';
import type { MergedTeam } from '../src/lib/scorePlayground.ts';

// Minimal MergedTeam for the fields weightedRanking reads.
function team(name: string, totalPoints: number, opts: Partial<MergedTeam> = {}): MergedTeam {
  return {
    key: name.toLowerCase(), name, track: null, position: 0, status: 'single',
    judgedIn: ['s1'], source: 's1', chosen: false, perSession: {},
    totalPoints, answerCount: 1, judgeCount: 1, overallRank: 0, trackRank: 0, ...opts,
  };
}

const votes: PublicResults = {
  kind: 'votes', maxScore: 5, generatedAt: null, count: 3,
  teams: [
    { teamName: '17 - ريّان', score: 5 },
    { teamName: '3 - AquaTwin', score: 4 },
    { teamName: '5 - أخضر', score: 3 }, // different name, number 5, for the number-fallback test
  ],
};
const ratings: PublicResults = {
  kind: 'ratings', maxScore: 35, generatedAt: null, count: 3,
  teams: [
    { teamName: '17 - ريّان', score: 28 },
    { teamName: '3 - AquaTwin', score: 35 },
    { teamName: '99 - NoPublic', score: null }, // exists but not rated yet
  ],
};

test('teamNumberOf reads the leading team number', () => {
  assert.equal(teamNumberOf('17 - ريّان'), '17');
  assert.equal(teamNumberOf(' 3 - AquaTwin'), '3');
  assert.equal(teamNumberOf('ريّان'), null);
});

test('parsePublicResults keeps name+score, nulls, and falls back maxScore', () => {
  const p = parsePublicResults('votes', { maxScore: 5, teams: [{ teamName: 'A', score: 4.22 }, { teamName: 'B', score: null }] });
  assert.equal(p.maxScore, 5);
  assert.equal(p.teams.length, 2);
  assert.equal(p.teams[1].score, null);
  // bad maxScore -> default per kind
  assert.equal(parsePublicResults('ratings', { teams: [] }).maxScore, 35);
  assert.throws(() => parsePublicResults('votes', { teams: 'nope' }), /لا توجد فرق/);
});

test('weightedRanking combines the three sources by weight (5/35/60) out of 100', () => {
  const merged = [
    team('17 - ريّان', 85, { position: 0, track: 'T1' }),
    team('3 - AquaTwin', 90, { position: 1, track: 'T1' }),
    team('99 - NoPublic', 50, { position: 2, track: 'T2' }),
  ];
  const w = weightedRanking(merged, [{ sessionId: 's1', totalPoints: 100 }], votes, ratings, PLAYGROUND_WEIGHTS);

  const byName = new Map(w.map((t) => [t.name, t]));
  const a = byName.get('17 - ريّان')!;
  assert.equal(a.platform.weighted, 51);  // 85/100*60
  assert.equal(a.votes.weighted, 5);      // 5/5*5
  assert.equal(a.ratings.weighted, 28);   // 28/35*35
  assert.equal(a.finalScore, 84);

  const b = byName.get('3 - AquaTwin')!;
  assert.equal(b.finalScore, 93);         // 54 + 4 + 35

  const c = byName.get('99 - NoPublic')!;
  assert.equal(c.finalScore, 30);         // 30 + 0 + 0
  assert.deepEqual(c.missing, ['votes', 'ratings']); // no vote match; rating is null

  // ranking by final score
  assert.deepEqual(w.map((t) => t.name), ['3 - AquaTwin', '17 - ريّان', '99 - NoPublic']);
  assert.equal(b.overallRank, 1);
  assert.equal(a.overallRank, 2);
  // track rank within T1
  assert.equal(b.trackRank, 1);
  assert.equal(a.trackRank, 2);
});

test('weightedRanking matches by team number when the name differs', () => {
  const merged = [team('5 - Greencloud', 80, { position: 0 })];
  const w = weightedRanking(merged, [{ sessionId: 's1', totalPoints: 100 }], votes, null, PLAYGROUND_WEIGHTS);
  assert.equal(w[0].votes.present, true);
  assert.equal(w[0].votes.weighted, 3); // "5 - أخضر" score 3 matched by number 5
  assert.equal(w[0].finalScore, 51); // 48 + 3 (no ratings loaded)
});

test('unjudged platform team contributes 0 from judging', () => {
  const merged = [team('17 - ريّان', 0, { status: 'unjudged', source: null })];
  const w = weightedRanking(merged, [{ sessionId: 's1', totalPoints: 100 }], votes, ratings, PLAYGROUND_WEIGHTS);
  assert.equal(w[0].platform.present, false);
  assert.equal(w[0].platform.weighted, 0);
  assert.equal(w[0].finalScore, 33); // 0 + 5 + 28
});

test('weights sum to 100', () => {
  const { platform, votes: v, ratings: r } = PLAYGROUND_WEIGHTS;
  assert.equal(platform + v + r, 100);
});

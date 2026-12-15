import { useState, useEffect, useMemo, useCallback, Fragment } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight, FlaskConical, Layers, Scale, Trophy, Users, Calendar, CheckCircle2, AlertTriangle,
  AlertCircle, RefreshCw, RotateCcw, ChevronDown, Loader2, ArrowUp, ArrowDown, GitMerge, ClipboardList, Info, Download
} from 'lucide-react';
import BrandHeader from '../components/BrandHeader';
import TrackPodium from '../components/TrackPodium';
import { getAllSessions, loadPlaygroundSession, type LoadedSession } from '../lib/playgroundData';
import {
  mergeSessions, playgroundJudges, verifyAgainstOfficial, mergeWarnings, sortSessions, type MergedTeam
} from '../lib/scorePlayground';
import {
  fetchPublicResults, weightedRanking, PLAYGROUND_WEIGHTS,
  type PublicResults,
} from '../lib/publicResults';
import { trackOrder } from '../lib/teamImport';
import { buildXlsx, XLSX_MIME } from '../lib/xlsxWriter';
import { playgroundSheets, exportFileName } from '../lib/playgroundExport';
import type { SessionSummary, LeaderboardEntry } from '../types';

type Slot =
  | { state: 'loading' }
  | { state: 'ready'; data: LoadedSession }
  | { state: 'error'; message: string };

type Filter = 'all' | 'judged' | 'unjudged' | 'conflict';

const fmt = (n: number) => n.toFixed(2);
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}`;

/**
 * Score playground: "what if" views of the results, for admins only.
 * READ-ONLY: reads sessions, judges and answers and recomputes the ranking in
 * the browser. Excluding judges or merging sessions here changes nothing in
 * the database, the official results or any session.
 */
export default function ScorePlaygroundPage() {
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [selected, setSelected] = useState<string[]>([]);
  const [slots, setSlots] = useState<Record<string, Slot>>({});
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [openTeam, setOpenTeam] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  // Public results from the other platform (read-only, fetched on demand)
  const [votes, setVotes] = useState<{ data?: PublicResults; error?: string }>({});
  const [ratings, setRatings] = useState<{ data?: PublicResults; error?: string }>({});
  const [publicState, setPublicState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [publicAt, setPublicAt] = useState<Date | null>(null);

  useEffect(() => {
    getAllSessions()
      .then((rows) => { setSessions(rows); setListState('ready'); })
      .catch((e) => { console.error('Error loading sessions:', e); setListState('error'); });
  }, []);

  const load = useCallback(async (summary: SessionSummary) => {
    setSlots((s) => ({ ...s, [summary.session_id]: { state: 'loading' } }));
    try {
      const data = await loadPlaygroundSession(summary);
      setSlots((s) => ({ ...s, [summary.session_id]: { state: 'ready', data } }));
    } catch (e) {
      console.error('Error loading session scores:', e);
      setSlots((s) => ({ ...s, [summary.session_id]: { state: 'error', message: 'تعذر تحميل درجات الجلسة' } }));
    }
  }, []);

  const toggleSession = (summary: SessionSummary) => {
    const sid = summary.session_id;
    if (selected.includes(sid)) {
      setSelected((sel) => sel.filter((x) => x !== sid));
      return;
    }
    setSelected((sel) => [...sel, sid]);
    const slot = slots[sid];
    if (!slot || slot.state === 'error') void load(summary);
  };

  /** Re-reads the session list too, so a session that ended since is seen as ended. */
  const reloadSelected = async () => {
    let list = sessions;
    try {
      list = await getAllSessions();
      setSessions(list);
    } catch (e) {
      console.error('Error reloading sessions:', e);
    }
    for (const sid of selected) {
      const summary = list.find((s) => s.session_id === sid);
      if (summary) void load(summary);
    }
  };

  // ------------------------------------------------------------ derived --

  const loadedList = useMemo(() => {
    const list = selected
      .map((sid) => slots[sid])
      .filter((s): s is Extract<Slot, { state: 'ready' }> => s?.state === 'ready')
      .map((s) => s.data);
    return list.length === selected.length ? list : null;
  }, [selected, slots]);

  const pgSessions = useMemo(() => (loadedList ? sortSessions(loadedList.map((l) => l.session)) : []), [loadedList]);
  const label = useMemo(() => new Map(pgSessions.map((s, i) => [s.sessionId, `جلسة ${i + 1}`])), [pgSessions]);
  const merged = useMemo(() => mergeSessions(pgSessions, excluded, choices), [pgSessions, excluded, choices]);
  const baseline = useMemo(
    () => (excluded.size ? new Map(mergeSessions(pgSessions, new Set(), choices).map((t) => [t.key, t])) : null),
    [pgSessions, excluded, choices]
  );
  const judges = useMemo(() => playgroundJudges(pgSessions), [pgSessions]);
  const warnings = useMemo(() => mergeWarnings(pgSessions), [pgSessions]);
  const weighted = useMemo(
    () => weightedRanking(
      merged,
      pgSessions.map((s) => ({ sessionId: s.sessionId, totalPoints: s.totalPoints })),
      votes.data ?? null, ratings.data ?? null,
    ),
    [merged, pgSessions, votes.data, ratings.data]
  );
  const verification = useMemo(
    () => new Map((loadedList ?? []).map((l) => [l.session.sessionId, verifyAgainstOfficial(l.session, l.official)])),
    [loadedList]
  );

  const multi = pgSessions.length > 1;
  const hasTracks = merged.some((t) => t.track);
  const conflicts = merged.filter((t) => t.status === 'conflict');
  const judged = merged.filter((t) => t.status !== 'unjudged');
  const unjudged = merged.filter((t) => t.status === 'unjudged');
  // A live session changes while it loads, so the check is only meaningful once it has ended
  const isLive = (sid: string) => pgSessions.find((s) => s.sessionId === sid)?.status !== 'completed';
  const mismatched = [...verification.entries()].filter(([sid, v]) => !v.ok && !isLive(sid));
  const activeSelected = pgSessions.filter((s) => s.status !== 'completed');
  const allCompleted = pgSessions.length > 0 && activeSelected.length === 0;

  const podium: LeaderboardEntry[] = merged.map((t) => ({
    teamName: t.name, track: t.track, totalPoints: t.totalPoints, answerCount: t.answerCount,
    judgeCount: t.judgeCount, overallRank: t.overallRank, trackRank: t.trackRank,
  }));
  const tracks = trackOrder([...merged].sort((a, b) => a.position - b.position));

  const filters: [Filter, string, number][] = [
    ['all', 'الكل', merged.length],
    ['judged', 'المقيّمة', judged.length],
    ['unjudged', 'لم تُقيَّم', unjudged.length],
    ...(multi ? [['conflict', 'في أكثر من جلسة', conflicts.length] as [Filter, string, number]] : []),
  ];

  const shown = merged.filter((t) =>
    filter === 'all' ? true : filter === 'judged' ? t.status !== 'unjudged' : t.status === filter);

  /**
   * Reads the two public endpoints from the other platform, on demand.
   * GET only; nothing is written anywhere. votes and ratings are fetched
   * independently so one failing (e.g. voting still open) does not block the other.
   */
  const fetchPublic = async () => {
    setPublicState('loading');
    const [v, r] = await Promise.allSettled([fetchPublicResults('votes'), fetchPublicResults('ratings')]);
    const vState = v.status === 'fulfilled' ? { data: v.value } : { error: v.reason instanceof Error ? v.reason.message : 'تعذر الجلب' };
    const rState = r.status === 'fulfilled' ? { data: r.value } : { error: r.reason instanceof Error ? r.reason.message : 'تعذر الجلب' };
    setVotes(vState); setRatings(rState); setPublicAt(new Date());
    setPublicState(vState.data || rState.data ? 'ok' : 'error');
  };

  const W = PLAYGROUND_WEIGHTS;
  const publicLoaded = Boolean(votes.data || ratings.data);
  const votesMatched = weighted.filter((t) => t.votes.present).length;
  const ratingsMatched = weighted.filter((t) => t.ratings.present).length;
  // TrackPodium shows a team only when answerCount > 0 (and uses judgeCount for the
  // "X of Y judges" note). The weighted score itself is finalScore; carry the real
  // judged counts from the merged teams so judged teams appear instead of the empty
  // state. Keys come from the same mergeSessions pass, so the lookup is exact.
  const mergedByKey = new Map(merged.map((m) => [m.key, m]));
  const weightedPodium: LeaderboardEntry[] = weighted.map((t) => {
    const m = mergedByKey.get(t.key);
    return {
      teamName: t.name, track: t.track, totalPoints: t.finalScore,
      answerCount: m?.answerCount ?? 0, judgeCount: m?.judgeCount ?? 0,
      overallRank: t.overallRank, trackRank: t.trackRank,
    };
  });

  /** Downloads exactly what is on screen as an Excel file (built in the browser). */
  const handleExport = () => {
    const now = new Date();
    const bytes = buildXlsx(playgroundSheets({
      sessions: pgSessions, merged, baseline, judges, excluded, verification, warnings, exportedAt: now,
      weighted: publicLoaded ? weighted : null, weights: W,
      publicSources: publicLoaded ? { votes: votes.data ?? null, ratings: ratings.data ?? null } : null,
    }), now);
    const url = URL.createObjectURL(new Blob([bytes], { type: XLSX_MIME }));
    const a = document.createElement('a');
    a.href = url;
    a.download = exportFileName(now);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const toggleJudge = (key: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  // -------------------------------------------------------------- views --

  const header = (
    <BrandHeader title="تجربة النتائج">
      <button className="btn btn-sm btn-pill btn-on-blue" onClick={() => navigate('/host')}>
        <ArrowRight />
        العودة للإدارة
      </button>
    </BrandHeader>
  );

  const rankChange = (t: MergedTeam) => {
    const before = baseline?.get(t.key);
    if (!before || t.status === 'unjudged') return <span className="text-secondary">—</span>;
    const d = before.overallRank - t.overallRank;
    if (d === 0) return <span className="text-secondary">—</span>;
    return d > 0
      ? <span className="text-success fw-700 flex items-center gap-1"><ArrowUp size={14} />{d}</span>
      : <span className="text-danger fw-700 flex items-center gap-1"><ArrowDown size={14} />{-d}</span>;
  };

  const scoreChange = (t: MergedTeam) => {
    const before = baseline?.get(t.key);
    if (!before) return <span className="text-secondary">—</span>;
    const d = Math.round((t.totalPoints - before.totalPoints) * 100) / 100;
    if (d === 0) return <span className="text-secondary">—</span>;
    return <span className={`fw-700 ${d > 0 ? 'text-success' : 'text-danger'}`} dir="ltr">{signed(d)}</span>;
  };

  const colCount = 4 + (excluded.size ? 2 : 0) + (hasTracks ? 2 : 0) + (multi ? 1 : 0);

  return (
    <div className="app-shell">
      {header}
      <div className="container">
        <div className="page-head">
          <div>
            <h1>تجربة النتائج</h1>
          </div>
        </div>

        {/* 1. Sessions ---------------------------------------------------- */}
        <div className="card mb-5">
          <div className="card-header">
            <div className="card-title">
              <div className="card-icon"><Layers /></div>
              <span>1. اختر الجلسات</span>
            </div>
            {selected.length > 0 && (
              <button className="btn btn-secondary btn-sm btn-pill" onClick={() => void reloadSelected()}>
                <RefreshCw />
                تحديث الدرجات
              </button>
            )}
          </div>

          {listState === 'loading' ? (
            <div className="loading-screen" style={{ minHeight: '120px' }}>
              <div className="spinner" />
              <div>جاري التحميل...</div>
            </div>
          ) : listState === 'error' ? (
            <div className="alert alert-danger" role="alert"><AlertCircle /><span>خطأ في تحميل الجلسات. تحقق من الاتصال وأعد تحميل الصفحة</span></div>
          ) : sessions.length === 0 ? (
            <div className="empty-state"><ClipboardList /><h3>لا توجد جلسات</h3></div>
          ) : (
            <ul className="list-plain">
              {sessions.map((s) => {
                const isSel = selected.includes(s.session_id);
                const slot = slots[s.session_id];
                const v = verification.get(s.session_id);
                return (
                  <li
                    key={s.session_id}
                    className={`list-row ${isSel ? 'list-row--active' : ''}`}
                    onClick={() => toggleSession(s)}
                    style={{ cursor: 'pointer' }}
                    data-session={s.session_id}
                  >
                    <div className="list-row__main">
                      <input
                        type="checkbox"
                        checked={isSel}
                        onChange={() => toggleSession(s)}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={`اختيار ${s.name}`}
                        style={{ width: '18px' }}
                      />
                      {isSel && label.get(s.session_id) && <span className="badge badge-primary">{label.get(s.session_id)}</span>}
                      <span className="fw-600">{s.name || `جلسة ${s.session_id}`}</span>
                      <span className="badge badge-neutral mono">{s.session_id}</span>
                      <span className={`badge ${s.status === 'completed' ? 'badge-neutral' : 'badge-success badge-dot'}`}>
                        {s.status === 'completed' ? 'منتهية' : 'نشطة'}
                      </span>
                      <span className="list-row__meta"><Calendar />{s.created_at ? new Date(s.created_at).toLocaleString('ar-SA') : ''}</span>
                      <span className="list-row__meta"><Users />{s.team_count} فريق</span>
                    </div>
                    {isSel && (
                      <div className="list-row__actions">
                        {slot?.state === 'loading' && <span className="text-xs text-secondary flex items-center gap-1"><Loader2 className="spin" size={14} /> جاري التحميل</span>}
                        {slot?.state === 'error' && <span className="badge badge-danger">{slot.message}</span>}
                        {slot?.state === 'ready' && v && (v.ok
                          ? <span className="badge badge-success" title="حساب هذه الصفحة يطابق ترتيب الخادم الرسمي"><CheckCircle2 size={12} /> مطابق للنتائج الرسمية</span>
                          : slot.data.session.status !== 'completed'
                            ? <span className="badge badge-info" title="وصلت إجابات جديدة أثناء التحميل. تتم المطابقة بعد انتهاء الجلسة"><RefreshCw size={12} /> جلسة نشطة: الأرقام تتغير أثناء التحكيم</span>
                            : <span className="badge badge-warning" title={v.issues.join('\n')}><AlertTriangle size={12} /> غير مطابق، حدّث الدرجات</span>)}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {selected.length > 0 && !loadedList && (
          <div className="card mb-5">
            <div className="loading-screen" style={{ minHeight: '120px' }}>
              <div className="spinner" />
              <div>جاري تحميل الدرجات...</div>
            </div>
          </div>
        )}

        {loadedList && pgSessions.length > 0 && (
          <>
            {/* Summary + warnings ------------------------------------------ */}
            <div className="panel panel--tint mb-5">
              <div className="stat-grid">
                <div className="stat-card stat-card--blue">
                  <div className="stat-value">{merged.length}</div>
                  <div className="stat-label">الفرق</div>
                </div>
                <div className="stat-card stat-card--green">
                  <div className="stat-value">{judged.length}</div>
                  <div className="stat-label">فرق مقيّمة</div>
                </div>
                <div className="stat-card stat-card--yellow">
                  <div className="stat-value">{unjudged.length}</div>
                  <div className="stat-label">لم تُقيَّم</div>
                </div>
                {multi && (
                  <div className="stat-card">
                    <div className="stat-value">{conflicts.length}</div>
                    <div className="stat-label">قُيّمت في أكثر من جلسة</div>
                  </div>
                )}
                <div className="stat-card stat-card--cyan">
                  <div className="stat-value">{judges.length - judges.filter((j) => excluded.has(j.key)).length} / {judges.length}</div>
                  <div className="stat-label">محكمون محتسبون</div>
                </div>
              </div>
            </div>

            {mismatched.length > 0 && (
              <div className="alert alert-warning" role="alert">
                <AlertTriangle />
                <div>
                  <div className="fw-700 mb-2">حساب هذه الصفحة لا يطابق النتائج الرسمية في {mismatched.map(([sid]) => label.get(sid)).join('، ')}. اضغط «تحديث الدرجات»:</div>
                  <ul className="upload-preview__issues">
                    {mismatched.flatMap(([sid, v]) => v.issues.slice(0, 5).map((i) => <li key={`${sid}${i}`}>{label.get(sid)}: {i}</li>))}
                  </ul>
                </div>
              </div>
            )}
            {activeSelected.length > 0 && (
              <div className="alert alert-info">
                <Info />
                <span>{activeSelected.map((s) => label.get(s.sessionId)).join('، ')} ما زالت نشطة، فقد تتغير الدرجات. اضغط «تحديث الدرجات» لأحدث الأرقام.</span>
              </div>
            )}
            {warnings.map((w) => (
              <div key={w} className="alert alert-warning"><AlertTriangle /><span>{w}</span></div>
            ))}

            {/* 2. Judges ---------------------------------------------------- */}
            <div className="card mb-5">
              <div className="card-header">
                <div className="card-title">
                  <div className="card-icon"><Scale /></div>
                  <span>2. المحكمون ({judges.length})</span>
                </div>
                {excluded.size > 0 && (
                  <button className="btn btn-secondary btn-sm btn-pill" onClick={() => setExcluded(new Set())}>
                    <RotateCcw />
                    إعادة جميع المحكمين
                  </button>
                )}
              </div>
              <p className="card-desc">
                أزل علامة الاختيار عن محكم لاستبعاد درجاته من جميع الفرق في الجلسات المختارة، وترى الترتيب الجديد فوراً.
              </p>
              {judges.length === 0 ? (
                <div className="empty-state"><Users /><p>لا يوجد محكمون في الجلسات المختارة</p></div>
              ) : (
                <div className="table-wrap">
                  <table className="leaderboard-table">
                    <thead>
                      <tr>
                        <th style={{ width: '56px' }}>محتسب</th>
                        <th>المحكم</th>
                        {multi && <th>الجلسات</th>}
                        <th className="num">الفرق التي قيّمها</th>
                        <th className="num">الإجابات</th>
                        <th className="num" title="متوسط مجموع درجاته للفرق التي أكمل تقييمها">متوسط ما منحه</th>
                      </tr>
                    </thead>
                    <tbody>
                      {judges.map((j) => {
                        const out = excluded.has(j.key);
                        return (
                          <tr key={j.key} onClick={() => toggleJudge(j.key)} style={{ cursor: 'pointer' }} data-judge={j.name}>
                            <td>
                              <input
                                type="checkbox"
                                checked={!out}
                                onChange={() => toggleJudge(j.key)}
                                onClick={(e) => e.stopPropagation()}
                                aria-label={`احتساب ${j.name}`}
                                style={{ width: '18px' }}
                              />
                            </td>
                            <td className={out ? 'text-secondary' : 'fw-600'} style={out ? { textDecoration: 'line-through' } : undefined}>
                              {j.name}
                              {out && <span className="badge badge-danger" style={{ marginInlineStart: '8px', textDecoration: 'none' }}>مستبعد</span>}
                            </td>
                            {multi && (
                              <td>
                                <span className="flex gap-1 flex-wrap">
                                  {j.sessions.map((sid) => <span key={sid} className="badge badge-neutral">{label.get(sid)}</span>)}
                                </span>
                              </td>
                            )}
                            <td className="num text-secondary">{j.teamCount}</td>
                            <td className="num text-secondary">{j.answerCount}</td>
                            <td className="num">{j.averageGiven === null ? '—' : fmt(j.averageGiven)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* 3. Conflicts ------------------------------------------------- */}
            {conflicts.length > 0 && (
              <div className="card mb-5" data-testid="conflicts">
                <div className="card-header">
                  <div className="card-title">
                    <div className="card-icon"><GitMerge /></div>
                    <span>3. فرق قُيّمت في أكثر من جلسة ({conflicts.length})</span>
                  </div>
                </div>
                <div className="alert alert-warning">
                  <AlertTriangle />
                  <span>
                    يجب ألا يُقيَّم الفريق في جلستين. تُحتسب جلسة واحدة فقط لكل فريق: اختر أيها.
                    الافتراضي هو الجلسة ذات الإجابات الأكثر.
                  </span>
                </div>
                <ul className="list-plain">
                  {conflicts.map((t) => (
                    <li key={t.key} className="list-row list-row--warning" data-conflict={t.name}>
                      <div className="list-row__main">
                        <span className="fw-700">{t.name}</span>
                        {!t.chosen && <span className="text-xs text-secondary">(اختيار افتراضي)</span>}
                      </div>
                      <div className="list-row__actions">
                        {t.judgedIn.map((sid) => {
                          const sc = t.perSession[sid];
                          const on = t.source === sid;
                          return (
                            <button
                              key={sid}
                              className={`btn btn-sm btn-pill ${on ? 'btn-primary' : 'btn-secondary'}`}
                              onClick={() => setChoices((c) => ({ ...c, [t.key]: sid }))}
                              aria-pressed={on}
                              data-source={sid}
                            >
                              {on && <CheckCircle2 />}
                              {label.get(sid)}: {fmt(sc.score)} · {sc.judgeCount} محكم · {sc.answerCount} إجابة
                            </button>
                          );
                        })}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* 4. Results --------------------------------------------------- */}
            <div className="card mb-5">
              <div className="card-header">
                <div className="card-title">
                  <div className="card-icon"><Trophy /></div>
                  <span>{conflicts.length > 0 ? '4' : '3'}. النتيجة {multi ? 'بعد الدمج' : ''}{excluded.size ? ` بدون ${excluded.size} محكم` : ''}</span>
                </div>
                <button className="btn btn-primary btn-sm btn-pill" onClick={handleExport} data-testid="export">
                  <Download />
                  تصدير إلى Excel
                </button>
              </div>
              <p className="text-xs text-secondary mb-4">
                التصدير ينزّل ملف Excel بما تراه الآن: الترتيب، والمحكمين المحتسبين والمستبعدين، ودرجة كل محكم لكل فريق، والجلسات المدموجة.
              </p>

              {judged.length > 0 && (
                <div className="panel mb-5">
                  <TrackPodium leaderboard={podium} trackOrder={tracks} final={allCompleted} />
                </div>
              )}

              <div className="track-chips mb-4" role="group" aria-label="تصفية الفرق">
                {filters.map(([key, text, n]) => (
                  <button
                    key={key}
                    type="button"
                    className={`track-chip ${filter === key ? 'track-chip--on' : ''}`}
                    onClick={() => setFilter(key)}
                    aria-pressed={filter === key}
                  >
                    {text} <b>{n}</b>
                  </button>
                ))}
              </div>

              <div className="table-wrap">
                <table className="leaderboard-table" data-testid="results">
                  <thead>
                    <tr>
                      <th style={{ width: '56px' }}>#</th>
                      {excluded.size > 0 && <th className="num" title="مقارنة بالترتيب مع جميع المحكمين">تغيّر الترتيب</th>}
                      <th>الفريق</th>
                      {hasTracks && <th>المسار</th>}
                      {hasTracks && <th className="num">ترتيبه في المسار</th>}
                      {multi && <th>الجلسة المحتسبة</th>}
                      <th className="num">المحكمون</th>
                      <th className="num">الدرجة</th>
                      {excluded.size > 0 && <th className="num" title="مقارنة بالدرجة مع جميع المحكمين">الفرق</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {shown.length === 0 && (
                      <tr><td colSpan={colCount} className="text-center text-secondary">لا توجد فرق في هذا التصنيف</td></tr>
                    )}
                    {shown.map((t) => {
                      const isOpen = openTeam === t.key;
                      const sessionsWithMarks = pgSessions.filter((s) => (t.perSession[s.sessionId]?.judges.length ?? 0) > 0);
                      return (
                        <Fragment key={t.key}>
                          <tr
                            onClick={() => setOpenTeam(isOpen ? null : t.key)}
                            style={{ cursor: 'pointer', background: isOpen ? 'var(--primary-tint)' : undefined }}
                            data-team={t.name}
                          >
                            <td>
                              {t.status === 'unjudged'
                                ? <span className="text-secondary">—</span>
                                : <span className={`rank-badge rank-badge--${t.overallRank}`}>{t.overallRank}</span>}
                            </td>
                            {excluded.size > 0 && <td className="num">{rankChange(t)}</td>}
                            <td className="fw-600">
                              <span className="flex items-center gap-2 flex-wrap">
                                {t.name}
                                {t.status === 'unjudged' && <span className="badge badge-warning">لم يُقيَّم</span>}
                                {t.status === 'conflict' && <span className="badge badge-danger">في أكثر من جلسة</span>}
                                <ChevronDown size={14} className={`chevron ${isOpen ? 'chevron--open' : ''}`} />
                              </span>
                            </td>
                            {hasTracks && <td>{t.track ? <span className="track-badge track-badge--sm">{t.track}</span> : '—'}</td>}
                            {hasTracks && <td className="num text-secondary">{t.status === 'unjudged' ? '—' : t.trackRank}</td>}
                            {multi && <td>{t.source ? <span className="badge badge-neutral">{label.get(t.source)}</span> : '—'}</td>}
                            <td className="num text-secondary">{t.judgeCount}</td>
                            <td className="num fw-700 text-primary" data-score>{fmt(t.totalPoints)}</td>
                            {excluded.size > 0 && <td className="num">{scoreChange(t)}</td>}
                          </tr>
                          {isOpen && (
                            <tr>
                              <td colSpan={colCount} style={{ padding: 0, background: 'var(--white)' }}>
                                {sessionsWithMarks.length === 0 ? (
                                  <div className="empty-state">لا توجد إجابات لهذا الفريق في الجلسات المختارة</div>
                                ) : sessionsWithMarks.map((s) => {
                                  const sc = t.perSession[s.sessionId];
                                  const counts = t.source === s.sessionId;
                                  return (
                                    <div key={s.sessionId} className="table-wrap" style={{ padding: '8px 16px 16px' }}>
                                      <div className="flex items-center gap-2 flex-wrap mb-2">
                                        <span className="badge badge-neutral">{label.get(s.sessionId)}</span>
                                        <span className="fw-600">{s.name}</span>
                                        <span className="text-sm">الدرجة {fmt(sc.score)}</span>
                                        {counts
                                          ? <span className="badge badge-success">محتسبة</span>
                                          : <span className="badge badge-warning">غير محتسبة</span>}
                                      </div>
                                      <table className="leaderboard-table">
                                        <thead>
                                          <tr>
                                            <th>المحكم</th>
                                            <th className="num">مجموع درجاته للفريق</th>
                                            <th className="num">الأسئلة المجابة</th>
                                            <th></th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {sc.judges.map((m) => (
                                            <tr key={m.judgeKey}>
                                              <td className={m.excluded ? 'text-secondary' : 'fw-600'} style={m.excluded ? { textDecoration: 'line-through' } : undefined}>{m.judgeName}</td>
                                              <td className="num">{fmt(m.points)}</td>
                                              <td className="num text-secondary">{m.answered} / {s.questionIds.length}</td>
                                              <td>{m.excluded ? <span className="badge badge-danger">مستبعد</span> : <span className="badge badge-success">محتسب</span>}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  );
                                })}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="formula-box mt-4 mb-0">
                <div className="formula-box__title"><FlaskConical /> طريقة الحساب</div>
                <div className="formula-box__body">
                  نفس معادلة النتائج الرسمية: درجة الفريق = مجموع متوسطات المحكمين لكل سؤال. المحكم المستبعد لا يدخل في أي متوسط.
                  عند الدمج يأخذ كل فريق درجته من جلسة واحدة فقط، ويُرتَّب الجميع معاً؛ الفرق المتعادلة تتشارك المركز.
                </div>
              </div>
            </div>

            {/* 5. Weighted final (audience + advisors + judging) ----------- */}
            <div className="card mb-5" data-testid="weighted">
              <div className="card-header">
                <div className="card-title">
                  <div className="card-icon"><Scale /></div>
                  <span>{conflicts.length > 0 ? '5' : '4'}. النتيجة النهائية الموزونة</span>
                </div>
                <div className="flex gap-2">
                  {publicState === 'ok' && (
                    <button className="btn btn-primary btn-sm btn-pill" onClick={handleExport} data-testid="export-weighted">
                      <Download />
                      تصدير إلى Excel
                    </button>
                  )}
                  <button className="btn btn-secondary btn-sm btn-pill" onClick={() => void fetchPublic()} disabled={publicState === 'loading'} data-testid="fetch-public">
                    {publicState === 'loading' ? <Loader2 className="spin" size={14} /> : <RefreshCw />}
                    {publicState === 'idle' ? 'جلب نتائج الجمهور والمستشارين' : 'إعادة الجلب'}
                  </button>
                </div>
              </div>
              <p className="card-desc">
                لكل فريق تُدمج ثلاث نتائج بالأوزان: تصويت الجمهور {W.votes}% + تقييم المستشارين {W.ratings}% + تحكيم هذه المنصة {W.platform}% = 100.
                تُجلب نتيجتا الجمهور والمستشارين من منصة مياهثون العامة للقراءة فقط عند الضغط على الزر؛ لا يتغيّر شيء في قاعدة البيانات ولا في الصفحات أو الأوزان الأخرى.
              </p>

              {publicState === 'idle' && (
                <div className="empty-state"><ClipboardList /><p>اضغط «جلب نتائج الجمهور والمستشارين» لحساب الترتيب النهائي الموزون من المصادر الثلاثة.</p></div>
              )}
              {publicState === 'loading' && (
                <div className="loading-screen" style={{ minHeight: '100px' }}><div className="spinner" /><div>جاري الجلب من المنصة الأخرى...</div></div>
              )}

              {(publicState === 'ok' || publicState === 'error') && (
                <>
                  <div className="stat-grid mb-4">
                    <div className={`stat-card ${votes.data ? 'stat-card--green' : ''}`}>
                      <div className="stat-value">{votes.data ? `${votesMatched}/${merged.length}` : '—'}</div>
                      <div className="stat-label">تصويت الجمهور {W.votes}%{votes.data ? ` — طُوبقت من ${votes.data.count}` : ''}</div>
                    </div>
                    <div className={`stat-card ${ratings.data ? 'stat-card--green' : ''}`}>
                      <div className="stat-value">{ratings.data ? `${ratingsMatched}/${merged.length}` : '—'}</div>
                      <div className="stat-label">تقييم المستشارين {W.ratings}%{ratings.data ? ` — طُوبقت من ${ratings.data.count}` : ''}</div>
                    </div>
                    <div className="stat-card stat-card--blue">
                      <div className="stat-value">{W.platform}%</div>
                      <div className="stat-label">تحكيم هذه المنصة (من {pgSessions[0]?.totalPoints ?? 100})</div>
                    </div>
                  </div>

                  {votes.error && <div className="alert alert-warning" role="alert"><AlertTriangle /><span>{votes.error}</span></div>}
                  {ratings.error && <div className="alert alert-warning" role="alert"><AlertTriangle /><span>{ratings.error}</span></div>}
                  {publicAt && (
                    <p className="text-xs text-secondary mb-4">
                      جُلبت {publicAt.toLocaleString('ar-SA')}.
                      {votes.data?.generatedAt ? ` التصويت مُحدَّث ${new Date(votes.data.generatedAt).toLocaleString('ar-SA')}.` : ''}
                    </p>
                  )}

                  {publicLoaded && (
                    <>
                      {judged.length > 0 && (
                        <div className="panel mb-5"><TrackPodium leaderboard={weightedPodium} trackOrder={tracks} final={allCompleted} /></div>
                      )}
                      <div className="table-wrap">
                        <table className="leaderboard-table" data-testid="weighted-results">
                          <thead>
                            <tr>
                              <th style={{ width: '56px' }}>#</th>
                              <th>الفريق</th>
                              {hasTracks && <th>المسار</th>}
                              <th className="num" title="درجة تحكيم هذه المنصة موزونة">التحكيم {W.platform}%</th>
                              <th className="num" title="درجة تصويت الجمهور موزونة">الجمهور {W.votes}%</th>
                              <th className="num" title="درجة تقييم المستشارين موزونة">المستشارون {W.ratings}%</th>
                              <th className="num">النهائية / 100</th>
                            </tr>
                          </thead>
                          <tbody>
                            {weighted.map((t) => (
                              <tr key={t.key} data-team={t.name}>
                                <td><span className={`rank-badge rank-badge--${t.overallRank}`}>{t.overallRank}</span></td>
                                <td className="fw-600">
                                  <span className="flex items-center gap-2 flex-wrap">
                                    {t.name}
                                    {votes.data && t.missing.includes('votes') && <span className="badge badge-warning">بلا تصويت</span>}
                                    {ratings.data && t.missing.includes('ratings') && <span className="badge badge-warning">بلا تقييم</span>}
                                  </span>
                                </td>
                                {hasTracks && <td>{t.track ? <span className="track-badge track-badge--sm">{t.track}</span> : '—'}</td>}
                                <td className="num" title={t.platform.present ? `${fmt(t.platform.score!)} من ${t.platform.max}` : 'لم يُقيَّم في هذه المنصة'}>{t.platform.present ? fmt(t.platform.weighted) : '—'}</td>
                                <td className="num" title={t.votes.present ? `${fmt(t.votes.score!)} من ${t.votes.max}` : 'لا مطابقة'}>{t.votes.present ? fmt(t.votes.weighted) : '—'}</td>
                                <td className="num" title={t.ratings.present ? `${fmt(t.ratings.score!)} من ${t.ratings.max}` : 'لا مطابقة أو لم يُقيَّم'}>{t.ratings.present ? fmt(t.ratings.weighted) : '—'}</td>
                                <td className="num fw-700 text-primary" data-weighted-score>{fmt(t.finalScore)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      <div className="formula-box mt-4 mb-0">
                        <div className="formula-box__title"><Scale /> طريقة حساب النتيجة الموزونة</div>
                        <div className="formula-box__body">
                          لكل مصدر: (درجة الفريق ÷ الدرجة القصوى للمصدر) × وزنه؛ النهائية = مجموع الثلاثة من 100.
                          يُطابَق الفريق بالاسم ثم برقمه. الفريق بلا مطابقة في مصدرٍ يأخذ صفراً منه ويُعلَّم. الدمج بين الجلسات يبقى كما هو ثم يدخل بوزن التحكيم {W.platform}%.
                        </div>
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

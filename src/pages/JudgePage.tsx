import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import {
  AlertCircle, LogIn, UserRound, CheckCircle2, Clock, Check, ListChecks, Send,
  Wifi, WifiOff, RefreshCw, CloudUpload, Link2Off
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import {
  getSessionDetail, getSession, getOrCreateJudge, getJudge, upsertAnswer,
  getJudgeAnswersForTeam, getJudgesBySession, touchJudge, getJudgeRoster
} from '../lib/supabaseService';
import { normalizeSessionParam } from '../lib/sessionRouting';
import { OfflineAnswerQueue, browserStorage } from '../lib/offlineQueue';
import { RealtimeManager } from '../lib/realtimeManager';
import { healthStore } from '../lib/connectionHealth';
import { useConnectionHealth } from '../hooks/useConnectionHealth';
import type { Question, QuestionChoice, SessionDetail, Session, PendingAnswer, RosterJudge } from '../types';

/**
 * Session check interval while the live connection is DOWN. While it is up,
 * team changes arrive by broadcast/database event in ~0.3 s and the connection
 * watchdog still checks the session every 15 s, so the 4 s check is skipped.
 * This cuts each iPad's requests by about 4x without slowing team changes.
 */
const POLL_MS = 4_000;
/** How often queued answers are retried while any are pending. */
const QUEUE_RETRY_MS = 8_000;
/** Presence ping so the host sees "last seen". */
const PRESENCE_MS = 60_000;

interface StoredJudge { name: string; token: string; id: string }

const judgeStorageKey = (sessionId: string) => `judge_${sessionId}`;

/** Judges are matched by name: stray or doubled spaces must not split one judge into two. */
const normalizeName = (name: string) => name.trim().replace(/\s+/g, ' ');

function readStoredJudge(sessionId: string): StoredJudge | null {
  try {
    const raw = localStorage.getItem(judgeStorageKey(sessionId));
    return raw ? (JSON.parse(raw) as StoredJudge) : null;
  } catch { return null; }
}

// The server works out the points from the choice; answers queued by an older
// build carry no choice_id and are matched by their text
const sendPending = async (p: PendingAnswer) => {
  await upsertAnswer({
    answer: p.answer, choice_id: p.choice_id, question_id: p.question_id,
    team_id: p.team_id, judge_id: p.judge_id, session_id: p.session_id
  });
};

type Phase = 'loading' | 'invalid' | 'ended' | 'join' | 'judging';

export default function JudgePage() {
  const { sessionId: sessionParam } = useParams();
  const sessionId = normalizeSessionParam(sessionParam);

  const [phase, setPhase] = useState<Phase>('loading');
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [judgeName, setJudgeName] = useState('');
  const [judge, setJudge] = useState<StoredJudge | null>(null);
  const [joinError, setJoinError] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinedNames, setJoinedNames] = useState<ReadonlySet<string>>(new Set());
  // Names to pick from (admin's judge roster). null = still loading; [] = no list
  // (empty or failed to load), in which case the judge types the name instead.
  const [roster, setRoster] = useState<RosterJudge[] | null>(null);

  const [currentTeam, setCurrentTeam] = useState<string | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);

  const health = useConnectionHealth();
  const queueRef = useRef<OfflineAnswerQueue | null>(null);
  const managerRef = useRef<RealtimeManager | null>(null);
  const currentTeamRef = useRef<string | null>(null);
  const judgeRef = useRef<StoredJudge | null>(null);
  judgeRef.current = judge;

  // ---------------------------------------------------------- load session --

  useEffect(() => {
    if (!sessionId) { setPhase('invalid'); return; }
    let cancelled = false;
    (async () => {
      try {
        const detail = await getSessionDetail(sessionId);
        if (cancelled) return;
        if (!detail) { setPhase('invalid'); return; }
        if (detail.status === 'completed') { setPhase('ended'); return; }
        setSession(detail);
        setQuestions(detail.questions);
        setCurrentTeam(detail.current_team_id ?? null);
        currentTeamRef.current = detail.current_team_id ?? null;

        // Automatic rejoin for a judge who already joined on this device
        const stored = readStoredJudge(sessionId);
        if (stored) {
          const row = await getJudge(stored.name, stored.token).catch(() => null);
          if (!cancelled && row && row.session_id === sessionId) {
            setJudge({ ...stored, id: row.id });
            setJudgeName(stored.name);
            setPhase('judging');
            return;
          }
          localStorage.removeItem(judgeStorageKey(sessionId));
        }
        setPhase('join');
      } catch (e) {
        console.error('Error loading session:', e);
        if (!cancelled) setPhase('invalid');
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId]);

  // ----------------------------------------------------------------- join --

  // Judges are matched by name, so warn when the typed name already joined this
  // session: using it takes over that judge's record (meant for switching devices).
  useEffect(() => {
    if (phase !== 'join' || !sessionId) return;
    let cancelled = false;
    getJudgesBySession(sessionId)
      .then((rows) => { if (!cancelled) setJoinedNames(new Set(rows.map((j) => j.name))); })
      .catch(() => undefined); // hint only; joining still works without it
    // No list after 8 s (bad Wi-Fi) or on error: fall back to typing the name.
    // A late answer is ignored so the field does not change under the judge.
    const fallback = setTimeout(() => { if (!cancelled) setRoster((r) => r ?? []); }, 8_000);
    getJudgeRoster()
      .then((rows) => { if (!cancelled) setRoster((r) => r ?? rows); })
      .catch((e) => {
        console.error('Error loading judge names:', e);
        if (!cancelled) setRoster((r) => r ?? []);
      })
      .finally(() => clearTimeout(fallback));
    return () => { cancelled = true; clearTimeout(fallback); };
  }, [phase, sessionId]);

  const pickFromList = roster !== null && roster.length > 0;

  const handleJoin = async () => {
    if (!sessionId || !session) return;
    const name = normalizeName(judgeName);
    if (!name) { setJoinError(pickFromList ? 'يرجى اختيار اسمك من القائمة' : 'يرجى إدخال اسمك'); return; }
    setJoining(true);
    setJoinError('');
    try {
      const fresh = await getSession(sessionId);
      if (!fresh || fresh.status === 'completed') { setPhase('ended'); return; }
      const token = crypto.randomUUID();
      const row = await getOrCreateJudge({ name, judge_token: token, session_id: sessionId });
      const stored: StoredJudge = { name, token, id: row.id };
      localStorage.setItem(judgeStorageKey(sessionId), JSON.stringify(stored));
      setJudge(stored);
      setPhase('judging');
    } catch (e) {
      console.error('Error joining session:', e);
      setJoinError('تعذر الانضمام، تحقق من الاتصال وحاول مرة أخرى');
    } finally {
      setJoining(false);
    }
  };

  // ------------------------------------------------- answers for a team --

  const loadMyAnswers = useCallback(async (team: string) => {
    const j = judgeRef.current;
    if (!sessionId || !j) return;
    try {
      const rows = await getJudgeAnswersForTeam(sessionId, j.id, team);
      const map: Record<string, string> = {};
      rows.forEach((r) => { map[r.question_id] = r.answer; });
      // Anything still queued locally wins over the server copy
      queueRef.current?.peek().forEach((p) => { if (p.team_id === team) map[p.question_id] = p.answer; });
      setSelectedAnswers(map);
    } catch (e) {
      console.error('Error loading previous answers:', e);
    }
  }, [sessionId]);

  /** Single entry point for every team/status signal (broadcast, db event, poll). */
  const applySessionState = useCallback((s: Pick<Session, 'current_team_id' | 'status'>) => {
    if (s.status === 'completed') {
      setPhase('ended');
      return;
    }
    const team = s.current_team_id ?? null;
    if (team && team !== currentTeamRef.current) {
      currentTeamRef.current = team;
      setCurrentTeam(team);
      setSubmitted(false);
      setSelectedAnswers({});
      void loadMyAnswers(team);
    }
  }, [loadMyAnswers]);

  // ------------------------------------------ realtime + queue lifecycle --

  useEffect(() => {
    if (phase !== 'judging' || !sessionId || !judge) return;

    const queue = new OfflineAnswerQueue(`answerQueue_${sessionId}_${judge.id}`, browserStorage());
    queueRef.current = queue;
    setPendingCount(queue.size);
    const unsubQueue = queue.subscribe(() => setPendingCount(queue.size));
    const flush = () => queue.flush(sendPending).catch(() => undefined);

    // Poll fallback doubles as the connectivity ping
    const poll = async () => {
      const s = await getSession(sessionId);
      if (!s) throw new Error('session missing');
      applySessionState(s);
    };

    healthStore.startSession(sessionId);
    const manager = new RealtimeManager({
      client: supabase,
      ping: poll,
      onResync: () => { void poll(); void flush(); }
    });
    managerRef.current = manager;
    manager.start([
      {
        name: `session-${sessionId}`,
        configure: (ch) => ch.on('broadcast', { event: 'team-change' }, (msg) => {
          healthStore.noteChannelEvent(`session-${sessionId}`);
          const p = (msg as { payload?: { currentTeam?: string; status?: string } }).payload || {};
          applySessionState({ current_team_id: p.currentTeam ?? null, status: (p.status as Session['status']) || 'active' });
        })
      },
      {
        name: `session-row-${sessionId}`,
        configure: (ch) => ch.on('postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `session_id=eq.${sessionId}` },
          (payload) => {
            healthStore.noteChannelEvent(`session-row-${sessionId}`);
            applySessionState(payload.new as Session);
          })
      }
    ]);

    // Send anything still waiting from before a reload FIRST, then load the saved
    // answers, so an answer that was mid-send is never shown as unanswered
    void flush().then(() => { if (currentTeamRef.current) void loadMyAnswers(currentTeamRef.current); });

    const pollTimer = setInterval(() => {
      if (healthStore.getState().status === 'connected') return; // live connection covers it
      poll().catch(() => undefined);
    }, POLL_MS);
    const queueTimer = setInterval(() => { if (queue.size > 0) void flush(); }, QUEUE_RETRY_MS);
    const presenceTimer = setInterval(() => { touchJudge(judge.id).catch(() => undefined); }, PRESENCE_MS);
    const onOnline = () => { queue.resetBackoff(); void flush(); };
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onOnline);

    return () => {
      clearInterval(pollTimer);
      clearInterval(queueTimer);
      clearInterval(presenceTimer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onOnline);
      unsubQueue();
      manager.stop();
      managerRef.current = null;
      queueRef.current = null;
      healthStore.endSession();
    };
  }, [phase, sessionId, judge, applySessionState, loadMyAnswers]);

  // Session ended while answers were still waiting on this iPad (it was offline
  // when the host pressed "end", or the judge reopens the link afterwards):
  // keep sending them until none are left.
  useEffect(() => {
    if (phase !== 'ended' || !sessionId) return;
    const stored = judgeRef.current ?? readStoredJudge(sessionId);
    if (!stored) return;
    const queue = new OfflineAnswerQueue(`answerQueue_${sessionId}_${stored.id}`, browserStorage());
    if (queue.size === 0) return;
    setPendingCount(queue.size);
    const unsub = queue.subscribe(() => setPendingCount(queue.size));
    const drain = () => { if (queue.size > 0) void queue.flush(sendPending).catch(() => undefined); };
    const onOnline = () => { queue.resetBackoff(); drain(); };
    drain();
    const timer = setInterval(drain, QUEUE_RETRY_MS);
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onOnline);
    return () => {
      clearInterval(timer);
      unsub();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onOnline);
    };
  }, [phase, sessionId]);

  const allAnswered = questions.length > 0 && questions.every((q) => selectedAnswers[q.id]);
  const currentTrack = currentTeam ? session?.teamTracks?.[currentTeam] ?? null : null;

  // -------------------------------------------------------------- actions --

  const handleAnswerSelect = (question: Question, choice: QuestionChoice) => {
    const team = currentTeamRef.current;
    if (!team || !judge || !sessionId) return;
    if (selectedAnswers[question.id] === choice.text) return;
    setSelectedAnswers((prev) => ({ ...prev, [question.id]: choice.text }));
    setSubmitted(false);
    queueRef.current?.enqueue({
      session_id: sessionId, team_id: team, judge_id: judge.id,
      question_id: question.id, choice_id: choice.id, answer: choice.text
    });
    void queueRef.current?.flush(sendPending).catch(() => undefined);
  };

  const handleSubmitFinal = () => {
    if (!allAnswered) {
      const missing = questions.length - Object.keys(selectedAnswers).length;
      alert(`يرجى الإجابة على جميع الأسئلة، متبقي ${missing} سؤال`);
      return;
    }
    setSubmitted(true);
  };

  const handleRefresh = () => { void managerRef.current?.reconnectAll('manual refresh'); };

  // ---------------------------------------------------------------- views --

  if (phase === 'loading') {
    return (
      <div className="auth-page">
        <div className="auth-card text-center">
          <img src="/brand/logo.png" alt="مياهثون" className="auth-card__logo" />
          <div className="spinner" style={{ margin: '12px auto' }} />
          <p className="text-secondary">جاري تحميل الجلسة...</p>
        </div>
      </div>
    );
  }

  if (phase === 'invalid' || phase === 'ended') {
    const ended = phase === 'ended';
    return (
      <div className="auth-page">
        <div className="auth-card text-center">
          <img src="/brand/logo.png" alt="مياهثون" className="auth-card__logo" />
          <div className="empty-state">
            {ended ? <CheckCircle2 /> : <Link2Off />}
            <h3>{ended ? 'انتهت جلسة التحكيم' : 'رابط الجلسة غير صالح'}</h3>
            <p>
              {ended && pendingCount > 0
                ? `جاري إرسال ${pendingCount} إجابة متبقية من هذا الجهاز. أبقِ الصفحة مفتوحة حتى يكتمل الإرسال.`
                : ended
                ? 'شكراً لمشاركتك. تم حفظ جميع إجاباتك.'
                : 'الانضمام للتحكيم يتم فقط عبر الرابط الخاص الذي يرسله المضيف لكل جلسة.'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'join') {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <img src="/brand/logo.png" alt="مياهثون" className="auth-card__logo" />
          <h1 className="auth-card__title">الانضمام للتحكيم</h1>
          <p className="auth-card__subtitle">{session?.name || 'جلسة تحكيم'}</p>

          <div className="text-center mb-5">
            <span className="session-badge">
              <span>معرف الجلسة</span>
              <span className="session-badge__code">{sessionId}</span>
            </span>
          </div>

          {joinError && (
            <div className="alert alert-danger" role="alert">
              <AlertCircle />
              <span>{joinError}</span>
            </div>
          )}

          <div className="field">
            <label htmlFor="judgeName">اسمك</label>
            {roster === null ? (
              <select id="judgeName" disabled value="" style={{ padding: '12px 14px', fontSize: '16px' }}>
                <option value="">جاري تحميل الأسماء...</option>
              </select>
            ) : pickFromList ? (
              <select
                id="judgeName"
                value={judgeName}
                onChange={(e) => { setJudgeName(e.target.value); setJoinError(''); }}
                style={{ padding: '12px 14px', fontSize: '16px' }}
              >
                <option value="" disabled>اختر اسمك من القائمة</option>
                {roster.map((j) => (
                  <option key={j.id} value={j.name}>
                    {j.organization ? `${j.name} — ${j.organization}` : j.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="judgeName"
                type="text"
                value={judgeName}
                onChange={(e) => { setJudgeName(e.target.value); setJoinError(''); }}
                onKeyDown={(e) => e.key === 'Enter' && handleJoin()}
                placeholder="أدخل اسمك الكامل"
                autoComplete="off"
                maxLength={60}
                style={{ padding: '12px 14px', fontSize: '16px' }}
              />
            )}
          </div>

          {joinedNames.has(normalizeName(judgeName)) && (
            <div className="alert alert-warning" role="status">
              <AlertCircle />
              <span>
                هذا الاسم انضم مسبقاً لهذه الجلسة. تابع فقط إذا كان اسمك وتريد المتابعة من هذا الجهاز،
                {pickFromList ? ' وإلا اختر اسمك الصحيح من القائمة.' : ' وإلا أضف اسم العائلة لتمييزه.'}
              </span>
            </div>
          )}

          <button className="btn btn-primary btn-lg btn-block" onClick={handleJoin} disabled={joining || roster === null}>
            {joining ? <RefreshCw className="spin" /> : <LogIn />}
            {joining ? 'جاري الانضمام...' : 'انضمام للجلسة'}
          </button>
        </div>
      </div>
    );
  }

  // ---- judging ----
  const answeredCount = questions.filter((q) => selectedAnswers[q.id]).length;
  const online = health.status === 'connected';
  const waitingForTeam = !currentTeam;

  return (
    <div className="judge-page">
      <div className="judge-page__inner">
        <div className="judge-page__topbar">
          <img src="/brand/logo2.png" alt="مياهثون" />
          <div className="flex items-center gap-2">
            {pendingCount > 0 && (
              <span className="judge-page__judge" title="إجابات بانتظار الإرسال">
                <CloudUpload />
                {pendingCount}
              </span>
            )}
            <button
              className={`conn-chip ${online ? 'conn-chip--connected' : health.status === 'reconnecting' ? 'conn-chip--reconnecting' : 'conn-chip--disconnected'}`}
              onClick={handleRefresh}
              title="إعادة الاتصال"
              style={{ cursor: 'pointer', background: 'rgba(255,255,255,0.14)', color: '#fff', borderColor: 'rgba(255,255,255,0.25)' }}
            >
              {online ? <Wifi /> : health.status === 'reconnecting' ? <RefreshCw className="spin" /> : <WifiOff />}
              {online ? 'متصل' : health.status === 'reconnecting' ? 'إعادة الاتصال' : 'غير متصل'}
            </button>
            <span className="judge-page__judge">
              <UserRound />
              {judge?.name}
            </span>
          </div>
        </div>

        <div className="judge-card">
          <div className="judge-team-banner">
            <h2>يتم تحكيم</h2>
            <div className="team-name">{currentTeam ?? 'بانتظار المضيف'}</div>
            {currentTrack && <div className="judge-team-banner__track">المسار: <b>{currentTrack}</b></div>}
          </div>

          {!online && (
            <div className="alert alert-warning">
              <WifiOff />
              <span>
                لا يوجد اتصال حالياً. يمكنك متابعة الإجابة، وسيتم إرسال إجاباتك تلقائياً عند عودة الاتصال
                {pendingCount > 0 ? ` (${pendingCount} بانتظار الإرسال)` : ''}.
              </span>
            </div>
          )}

          {submitted ? (
            <div className="judge-waiting">
              <div className="judge-waiting__done">
                <CheckCircle2 />
                <h2>{pendingCount > 0 ? 'جاري إرسال إجاباتك...' : 'تم إرسال إجاباتك بنجاح'}</h2>
                <p>{pendingCount > 0 ? `${pendingCount} إجابة بانتظار الاتصال` : 'شكراً لك على مشاركتك في التحكيم'}</p>
              </div>
              <div className="judge-waiting__next">
                <div className="spinner spinner--lg" style={{ margin: '0 auto' }} />
                <h3>في انتظار الفريق التالي...</h3>
                <p>سيتم عرض الفريق الجديد تلقائياً عندما ينتقل المضيف إليه</p>
              </div>
            </div>
          ) : waitingForTeam || questions.length === 0 ? (
            <div className="empty-state">
              <Clock />
              <h3>{waitingForTeam ? 'في انتظار بدء التحكيم...' : 'لا توجد أسئلة في هذه الجلسة'}</h3>
              <p>سيبدأ التحكيم فور اختيار المضيف للفريق الأول</p>
            </div>
          ) : (
            <>
              {questions.map((question, index) => (
                <div key={question.id} className="question-block">
                  <span className="question-block__num">السؤال {index + 1}</span>
                  <div className="question-block__text">{question.text}</div>
                  <div className="choice-grid">
                    {question.choices.map((choice) => {
                      const isSelected = selectedAnswers[question.id] === choice.text;
                      return (
                        <button
                          key={choice.id}
                          className={`answer-btn ${isSelected ? 'selected' : ''}`}
                          onClick={() => handleAnswerSelect(question, choice)}
                          aria-pressed={isSelected}
                        >
                          <div>{choice.text}</div>
                          {isSelected && <span className="answer-btn__check"><Check /></span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}

              <div className={`judge-progress ${allAnswered ? 'judge-progress--done' : ''}`}>
                <div className="judge-progress__label">
                  {allAnswered ? <CheckCircle2 /> : <ListChecks />}
                  {allAnswered
                    ? 'تم الإجابة على جميع الأسئلة'
                    : `تم الإجابة على ${answeredCount} من ${questions.length} أسئلة`}
                </div>
                <div className="progress">
                  <div className="progress__bar" style={{ width: `${(answeredCount / questions.length) * 100}%` }} />
                </div>
              </div>

              <button
                className="btn btn-primary btn-lg btn-block mt-4"
                onClick={handleSubmitFinal}
                style={{ opacity: allAnswered ? 1 : 0.7 }}
              >
                <Send />
                إرسال الإجابات النهائية
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

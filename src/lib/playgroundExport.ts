/**
 * The score playground's current view as spreadsheet sheets (for the Excel
 * export). Pure: the page passes in what it shows; nothing is read or written.
 */
import type { SheetSpec, Cell } from './xlsxWriter.ts';
import type { MergedTeam, PlaygroundJudge, PlaygroundSession, Verification } from './scorePlayground.ts';
import type { WeightedTeam, Weights, PublicResults } from './publicResults.ts';

export interface PlaygroundExportInput {
  /** Selected sessions, oldest first (their order gives "جلسة 1", "جلسة 2") */
  sessions: PlaygroundSession[];
  merged: MergedTeam[];
  /** Same merge with every judge counted; null when no judge is excluded */
  baseline: Map<string, MergedTeam> | null;
  judges: PlaygroundJudge[];
  excluded: ReadonlySet<string>;
  verification: Map<string, Verification>;
  warnings: string[];
  exportedAt: Date;
  /** Weighted 3-source ranking; null/absent when public results were not fetched */
  weighted?: WeightedTeam[] | null;
  weights?: Weights;
  publicSources?: { votes: PublicResults | null; ratings: PublicResults | null } | null;
}

const STATUS: Record<MergedTeam['status'], string> = {
  single: 'مقيّم',
  conflict: 'قُيّم في أكثر من جلسة',
  unjudged: 'لم يُقيَّم',
};

const pad = (n: number) => String(n).padStart(2, '0');
/** 2026-12-20 14:05 in local time (the admin's clock) */
export function formatStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function exportFileName(d: Date): string {
  return `تجربة-النتائج-${formatStamp(d).replace(' ', '-').replace(':', '')}.xlsx`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function playgroundSheets(input: PlaygroundExportInput): SheetSpec[] {
  const { sessions, merged, baseline, judges, excluded, verification, warnings, exportedAt } = input;
  const weighted = input.weighted ?? null;
  const weights = input.weights ?? null;
  const publicSources = input.publicSources ?? null;
  const label = new Map(sessions.map((s, i) => [s.sessionId, `جلسة ${i + 1}`]));
  const multi = sessions.length > 1;
  const hasTracks = merged.some((t) => t.track);
  const changed = excluded.size > 0 && baseline !== null;

  // ---- Results: the ranking exactly as on screen
  const resultsHead: Cell[] = [
    'الترتيب', 'الفريق',
    ...(hasTracks ? ['المسار', 'الترتيب في المسار'] : []),
    'الحالة',
    ...(multi ? ['الجلسة المحتسبة'] : []),
    'المحكمون', 'الإجابات', 'الدرجة',
    ...(changed ? ['الدرجة مع جميع المحكمين', 'الفرق', 'الترتيب مع جميع المحكمين', 'تغيّر الترتيب'] : []),
  ];
  const resultsRows: Cell[][] = merged.map((t) => {
    const before = baseline?.get(t.key);
    const judged = t.status !== 'unjudged';
    return [
      judged ? t.overallRank : '—',
      t.name,
      ...(hasTracks ? [t.track ?? '', judged ? t.trackRank : '—'] : []),
      STATUS[t.status],
      ...(multi ? [t.source ? label.get(t.source) ?? '' : '—'] : []),
      t.judgeCount, t.answerCount, t.totalPoints,
      ...(changed ? [
        before?.totalPoints ?? 0,
        r2(t.totalPoints - (before?.totalPoints ?? 0)),
        before && before.status !== 'unjudged' ? before.overallRank : '—',
        before && before.status !== 'unjudged' && judged ? before.overallRank - t.overallRank : '—',
      ] : []),
    ];
  });

  // ---- Judges
  const judgesRows: Cell[][] = [
    ['المحكم', 'الحالة', ...(multi ? ['الجلسات'] : []), 'الفرق التي قيّمها', 'الإجابات', 'متوسط ما منحه'],
    ...judges.map((j) => [
      j.name,
      excluded.has(j.key) ? 'مستبعد' : 'محتسب',
      ...(multi ? [j.sessions.map((sid) => label.get(sid) ?? sid).join('، ')] : []),
      j.teamCount, j.answerCount, j.averageGiven,
    ]),
  ];

  // ---- Judge marks: each judge's own total for each team (counted session)
  const marksHead: Cell[] = ['الترتيب', 'الفريق', ...(multi ? ['الجلسة المحتسبة'] : []), 'الدرجة',
    ...judges.map((j) => (excluded.has(j.key) ? `${j.name} (مستبعد)` : j.name))];
  const marksRows: Cell[][] = merged.map((t) => {
    const sc = t.source ? t.perSession[t.source] : null;
    return [
      t.status !== 'unjudged' ? t.overallRank : '—', t.name,
      ...(multi ? [t.source ? label.get(t.source) ?? '' : '—'] : []),
      t.totalPoints,
      ...judges.map((j) => sc?.judges.find((m) => m.judgeKey === j.key)?.points ?? null),
    ];
  });

  // ---- Settings: what this playground is
  const conflicts = merged.filter((t) => t.status === 'conflict');
  const settings: Cell[][] = [
    ['البند', 'القيمة'],
    ['الملف', 'تجربة النتائج (ليست النتيجة الرسمية). لم يُحفظ أو يتغير شيء في النظام.'],
    ['وقت التصدير', formatStamp(exportedAt)],
    ['عدد الجلسات', sessions.length],
    ['المحكمون المستبعدون', excluded.size ? judges.filter((j) => excluded.has(j.key)).map((j) => j.name).join('، ') : 'لا أحد'],
    ['طريقة الحساب', 'درجة الفريق = مجموع متوسطات المحكمين لكل سؤال (نفس معادلة النتائج الرسمية). عند الدمج يأخذ كل فريق درجته من جلسة واحدة فقط.'],
    [],
    [{ value: 'الجلسات', bold: true }],
    [{ value: 'الرمز', bold: true }, { value: 'الاسم', bold: true }, { value: 'الرقم', bold: true }, { value: 'تاريخ الإنشاء', bold: true }, { value: 'الحالة', bold: true }, { value: 'مطابقة النتائج الرسمية', bold: true }],
    ...sessions.map((s) => {
      const v = verification.get(s.sessionId);
      return [
        label.get(s.sessionId) ?? '', s.name, s.sessionId,
        s.createdAt ? formatStamp(new Date(s.createdAt)) : '',
        s.status === 'completed' ? 'منتهية' : 'نشطة',
        !v ? '' : v.ok ? 'مطابق'
          : s.status !== 'completed' ? 'جلسة نشطة: الأرقام تتغير أثناء التحكيم'
            : `غير مطابق: ${v.issues.slice(0, 3).join(' | ')}`,
      ];
    }),
    ...(conflicts.length ? [
      [],
      [{ value: 'فرق قُيّمت في أكثر من جلسة', bold: true }],
      [{ value: 'الفريق', bold: true }, { value: 'الجلسة المحتسبة', bold: true }, { value: 'طريقة الاختيار', bold: true }, { value: 'الدرجات في الجلسات', bold: true }],
      ...conflicts.map((t): Cell[] => [
        t.name,
        t.source ? label.get(t.source) ?? '' : '',
        t.chosen ? 'اختيار المسؤول' : 'افتراضي (الجلسة ذات الإجابات الأكثر)',
        t.judgedIn.map((sid) => `${label.get(sid)}: ${t.perSession[sid].score.toFixed(2)} (${t.perSession[sid].judgeCount} محكم)`).join('، '),
      ]),
    ] : []),
    ...(warnings.length ? [[], [{ value: 'تنبيهات', bold: true }], ...warnings.map((w): Cell[] => [w])] : []),
    ...(weighted && weights ? [
      [],
      [{ value: 'النتيجة النهائية الموزونة', bold: true }],
      ['الأوزان', `تصويت الجمهور ${weights.votes}% + تقييم المستشارين ${weights.ratings}% + تحكيم هذه المنصة ${weights.platform}% = 100`],
      ['المصدر', 'نتيجتا الجمهور والمستشارين تُجلبان من منصة مياهثون العامة للقراءة فقط؛ يُطابَق الفريق بالاسم ثم برقمه'],
      ['تصويت الجمهور', publicSources?.votes ? `مُحمّل (من ${publicSources.votes.maxScore}، ${publicSources.votes.count} فريق)` : 'غير مُحمّل'],
      ['تقييم المستشارين', publicSources?.ratings ? `مُحمّل (من ${publicSources.ratings.maxScore}، ${publicSources.ratings.count} فريق)` : 'غير مُحمّل'],
    ] : []),
  ];

  // ---- Weighted final (only when public results were fetched)
  const wTracks = (weighted ?? []).some((t) => t.track);
  const weightedSheet: SheetSpec | null = weighted && weighted.length && weights ? {
    name: 'النتيجة الموزونة',
    rows: [
      [
        'الترتيب', 'الفريق',
        ...(wTracks ? ['المسار'] : []),
        `التحكيم ${weights.platform}%`, `الجمهور ${weights.votes}%`, `المستشارون ${weights.ratings}%`,
        'النهائية /100', 'ملاحظات',
      ],
      ...weighted.map((t): Cell[] => [
        t.overallRank, t.name,
        ...(wTracks ? [t.track ?? ''] : []),
        t.platform.present ? r2(t.platform.weighted) : '—',
        t.votes.present ? r2(t.votes.weighted) : '—',
        t.ratings.present ? r2(t.ratings.weighted) : '—',
        r2(t.finalScore),
        t.missing.map((m) => (m === 'votes' ? 'بلا تصويت' : 'بلا تقييم')).join('، '),
      ]),
    ],
    widths: [9, 30, ...(wTracks ? [18] : []), 14, 14, 16, 12, 20],
  } : null;

  return [
    {
      name: 'النتائج',
      rows: [resultsHead, ...resultsRows],
      widths: [9, 30, ...(hasTracks ? [18, 11] : []), 20, ...(multi ? [14] : []), 10, 10, 10, ...(changed ? [14, 10, 14, 12] : [])],
    },
    ...(weightedSheet ? [weightedSheet] : []),
    { name: 'المحكمون', rows: judgesRows, widths: [32, 10, ...(multi ? [20] : []), 14, 10, 14] },
    { name: 'درجات المحكمين', rows: [marksHead, ...marksRows], widths: [9, 30, ...(multi ? [14] : []), 10, ...judges.map(() => 16)] },
    { name: 'الإعدادات', rows: settings, widths: [26, 60, 12, 18, 10, 40], header: true },
  ];
}

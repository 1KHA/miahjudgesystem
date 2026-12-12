import { test } from 'node:test';
import assert from 'node:assert/strict';
import readXlsxFile from 'read-excel-file/node';
import { buildXlsx, columnName, sheetNames, crc32 } from '../src/lib/xlsxWriter.ts';
import { playgroundSheets, exportFileName } from '../src/lib/playgroundExport.ts';
import { mergeSessions, playgroundJudges, verifyAgainstOfficial, mergeWarnings, sortSessions, type PlaygroundSession } from '../src/lib/scorePlayground.ts';

const read = async (bytes: Uint8Array) => readXlsxFile(Buffer.from(bytes), { trim: false });

test('helpers: column letters, crc32, safe unique sheet names', () => {
  assert.deepEqual([0, 25, 26, 51, 701, 702].map(columnName), ['A', 'Z', 'AA', 'AZ', 'ZZ', 'AAA']);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  assert.deepEqual(sheetNames(['النتائج', 'a/b:c*?', 'النتائج', '', 'x'.repeat(40)]),
    ['النتائج', 'a b c', 'النتائج 2', 'Sheet4', 'x'.repeat(31)]);
});

test('a workbook round-trips: Arabic text, numbers, special characters, empty cells, many columns', async () => {
  const wide = Array.from({ length: 30 }, (_, i) => i + 1);
  const bytes = buildXlsx([
    {
      name: 'النتائج',
      rows: [
        ['الترتيب', 'الفريق', 'الدرجة'],
        [1, 'فريق «المياه» & <الأمل> "1"', 60.67],
        [2, '=SUM(A1:A2)', 100],
        [3, 'سطر\u0001فيه رمز تحكم', null],
        ['—', '', 0],
      ],
      widths: [9, 30, 10],
    },
    { name: 'عريض', rows: [wide] },
  ]);
  // a zip: local header first, end-of-central-directory last, 7 parts
  assert.equal(new DataView(bytes.buffer).getUint32(0, true), 0x04034B50);
  const eocd = new DataView(bytes.buffer, bytes.length - 22);
  assert.equal(eocd.getUint32(0, true), 0x06054B50);
  assert.equal(eocd.getUint16(10, true), 7);

  const sheets = await read(bytes);
  assert.deepEqual(sheets.map((s) => s.sheet), ['النتائج', 'عريض']);
  const rows = sheets[0].data;
  assert.deepEqual(rows[0], ['الترتيب', 'الفريق', 'الدرجة']);
  assert.deepEqual(rows[1], [1, 'فريق «المياه» & <الأمل> "1"', 60.67]);
  assert.deepEqual(rows[2], [2, '=SUM(A1:A2)', 100]); // text, not a formula
  assert.deepEqual(rows[3], [3, 'سطرفيه رمز تحكم', null]);
  assert.deepEqual(rows[4], ['—', null, 0]);
  assert.deepEqual(sheets[1].data[0], wide);
});

test('the sheet XML is right-to-left with a frozen bold header and column widths', () => {
  const bytes = buildXlsx([{ name: 'س', rows: [['أ', 'ب'], [1, 2.5]], widths: [12, 20] }]);
  const text = new TextDecoder().decode(bytes);
  assert.match(text, /<sheetView workbookViewId="0" rightToLeft="1"><pane ySplit="1"/);
  assert.match(text, /<col min="2" max="2" width="20" customWidth="1"\/>/);
  assert.match(text, /<c r="A1" t="inlineStr" s="1">/);   // bold header
  assert.match(text, /<c r="B2" s="2"><v>2.5<\/v><\/c>/); // 0.00 format
  assert.throws(() => buildXlsx([]));
});

// --- the playground export ----------------------------------------------

function session(id: string, createdAt: string, judges: [string, string][], answers: [string, string, string, number][]): PlaygroundSession {
  return {
    sessionId: id, name: `اليوم ${id}`, createdAt, status: 'completed', totalPoints: 100,
    teams: [['فريق 1', 'مسار أ'], ['فريق 2', 'مسار أ'], ['فريق 3', 'مسار ب'], ['فريق 4', 'مسار ب']].map(([name, track], i) => ({ name, track, position: i })),
    questionIds: ['q1', 'q2'],
    judges: judges.map(([jid, name]) => ({ id: jid, name })),
    answers: answers.map(([team_id, judge_id, question_id, points]) => ({ team_id, judge_id, question_id, points })),
  };
}

test('the playground export holds what the screen shows: ranking, exclusions, conflicts, judge marks', async () => {
  const day1 = session('d1', '2026-12-20T08:00:00Z', [['a1', 'محكم أ'], ['b1', 'محكم ب']], [
    ['فريق 1', 'a1', 'q1', 60], ['فريق 1', 'a1', 'q2', 40], ['فريق 1', 'b1', 'q1', 30], ['فريق 1', 'b1', 'q2', 20],
    ['فريق 2', 'a1', 'q1', 30], ['فريق 2', 'a1', 'q2', 30], ['فريق 2', 'b1', 'q1', 60], ['فريق 2', 'b1', 'q2', 40],
  ]);
  const day2 = session('d2', '2026-12-21T08:00:00Z', [['a2', 'محكم أ'], ['c2', 'محكم ج']], [
    ['فريق 3', 'a2', 'q1', 60], ['فريق 3', 'a2', 'q2', 40], ['فريق 3', 'c2', 'q1', 48], ['فريق 3', 'c2', 'q2', 32],
    ['فريق 1', 'c2', 'q1', 6], // stray tap: conflict
  ]);
  const sessions = sortSessions([day2, day1]);
  const excluded = new Set(['محكم ب']);
  const merged = mergeSessions(sessions, excluded);
  const baseline = new Map(mergeSessions(sessions).map((t) => [t.key, t]));
  const when = new Date(2026, 11, 21, 14, 5);
  const specs = playgroundSheets({
    sessions, merged, baseline, excluded,
    judges: playgroundJudges(sessions),
    verification: new Map(sessions.map((s) => [s.sessionId, verifyAgainstOfficial(s, [])])),
    warnings: mergeWarnings(sessions),
    exportedAt: when,
  });
  assert.equal(exportFileName(when), 'تجربة-النتائج-2026-12-21-1405.xlsx');

  const book = await read(buildXlsx(specs, when));
  assert.deepEqual(book.map((s) => s.sheet), ['النتائج', 'المحكمون', 'درجات المحكمين', 'الإعدادات']);

  const [head, ...rows] = book[0].data;
  assert.deepEqual(head, ['الترتيب', 'الفريق', 'المسار', 'الترتيب في المسار', 'الحالة', 'الجلسة المحتسبة', 'المحكمون', 'الإجابات', 'الدرجة',
    'الدرجة مع جميع المحكمين', 'الفرق', 'الترتيب مع جميع المحكمين', 'تغيّر الترتيب']);
  assert.deepEqual(rows.map((r) => r[1]), merged.map((t) => t.name));
  // فريق 1 without judge B: 100 (judge A only), was 75 with everyone
  const t1 = rows.find((r) => r[1] === 'فريق 1')!;
  assert.deepEqual([t1[0], t1[4], t1[5], t1[8], t1[9], t1[10]], [1, 'قُيّم في أكثر من جلسة', 'جلسة 1', 100, 75, 25]);
  const t4 = rows.find((r) => r[1] === 'فريق 4')!;
  assert.deepEqual([t4[0], t4[4], t4[5], t4[8]], ['—', 'لم يُقيَّم', '—', 0]);

  const judgesSheet = book[1].data;
  assert.deepEqual(judgesSheet.find((r) => r[0] === 'محكم ب')!.slice(0, 2), ['محكم ب', 'مستبعد']);
  assert.deepEqual(judgesSheet.find((r) => r[0] === 'محكم أ')!.slice(0, 3), ['محكم أ', 'محتسب', 'جلسة 1، جلسة 2']);

  const marks = book[2].data;
  assert.ok(marks[0].includes('محكم ب (مستبعد)'));
  const m3 = marks.find((r) => r[1] === 'فريق 3')!;
  const col = (name: string) => marks[0].indexOf(name);
  assert.deepEqual([m3[col('محكم أ')], m3[col('محكم ج')]], [100, 80]);

  const settings = book[3].data.map((r) => r.filter((c) => c !== null).join(' | '));
  assert.ok(settings.some((r) => r.includes('المحكمون المستبعدون | محكم ب')));
  assert.ok(settings.some((r) => r.startsWith('فريق 1 | جلسة 1 | افتراضي')));
  assert.ok(settings.some((r) => r.includes('2026-12-21 14:05')));
});

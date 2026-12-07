import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSheet } from 'read-excel-file/node';
import { parseJudgeRows, JUDGE_IMPORT_LIMITS } from '../src/lib/judgeImport.ts';

test('judgemiyah.xlsx (no header: A organization, B name) gives the 14 judges in file order', async () => {
  const r = parseJudgeRows(await readSheet('tests/fixtures/judges-miyah.xlsx'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.judges.length, 14);
  assert.deepEqual(r.judges[0], { name: 'م. محمد مشبب القحطاني', organization: 'تحلية المياه', row: 1 });
  assert.deepEqual(r.judges[13], { name: 'د. نورة شهاب', organization: 'إنوما - نيوم', row: 14 });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0].message, /العمود الأول الجهة/);
});

test('a header row finds the columns by name, in any order, below a title row', () => {
  const r = parseJudgeRows([
    ['قائمة المحكمين'],
    [],
    ['الجهة', 'اسم المحكم'],
    ['وزارة', 'د. سارة'],
    ['', 'م. خالد'],
  ]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.judges, [
    { name: 'د. سارة', organization: 'وزارة', row: 4 },
    { name: 'م. خالد', organization: null, row: 5 },
  ]);
});

test('English headers work, and the organization column is optional', () => {
  const r = parseJudgeRows([['Name'], ['Ali'], ['Mona']]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.judges.map((j) => [j.name, j.organization]), [['Ali', null], ['Mona', null]]);
});

test('a single column without a header is a list of names', () => {
  const r = parseJudgeRows([['د. علي'], ['أ. نوال']]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.judges.map((j) => j.name), ['د. علي', 'أ. نوال']);
  assert.match(r.warnings[0].message, /اسم المحكم/);
});

test('empty names, duplicates (spacing ignored) and over-long names are row errors', () => {
  const r = parseJudgeRows([
    ['الاسم', 'الجهة'],
    ['د. علي', 'أ'],
    ['', 'ب'],
    ['د.  علي ', 'ج'],
    ['x'.repeat(JUDGE_IMPORT_LIMITS.maxNameLength + 1), 'د'],
  ]);
  assert.deepEqual(r.judges.map((j) => j.name), ['د. علي']);
  assert.deepEqual(r.errors.map((e) => e.row), [3, 4, 5]);
  assert.match(r.errors[0].message, /فارغ/);
  assert.match(r.errors[1].message, /مكرر.*السطر 2/);
  assert.match(r.errors[2].message, /أطول/);
});

test('invisible characters Excel carries around Arabic text are removed', () => {
  const r = parseJudgeRows([['الاسم'], ['‏د. نورة‎ شهاب﻿']]);
  assert.equal(r.judges[0].name, 'د. نورة شهاب');
});

test('an empty file and a header without a name column are file errors', () => {
  assert.match(parseJudgeRows([[], ['', '']]).errors[0].message, /فارغ/);
  const r = parseJudgeRows([['الجهة'], ['وزارة']]);
  assert.equal(r.judges.length, 0);
  assert.match(r.errors[0].message, /اسم المحكم/);
});

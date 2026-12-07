/**
 * Judge roster import: turns spreadsheet rows (from .xlsx or .csv) into
 * validated { name, organization } records for judge_roster.
 *
 * Pure and dependency-free (like teamImport) so it runs in the browser and in
 * Node unit tests. The page reads the file with `read-excel-file`.
 */
import { cleanCell, nameKey, findColumn, type ImportIssue } from './teamImport.ts';

export interface ImportedJudge {
  name: string;
  organization: string | null;
  /** Spreadsheet row number as the user sees it (1-based). */
  row: number;
}

export interface JudgeImportResult {
  judges: ImportedJudge[];
  errors: ImportIssue[];
  warnings: ImportIssue[];
}

export const JUDGE_IMPORT_LIMITS = {
  maxJudges: 300,
  maxNameLength: 80,
  maxOrganizationLength: 120,
  maxFileBytes: 2 * 1024 * 1024,
} as const;

const NAME_HEADERS = ['اسم المحكم', 'المحكم', 'المحكمين', 'اسم المحكمة', 'المحكمة', 'الاسم', 'اسم', 'judge', 'judge name', 'judges', 'name'];
const ORG_HEADERS = ['الجهة', 'جهة', 'جهة العمل', 'الجهة التابع لها', 'المنظمة', 'المؤسسة', 'الشركة', 'organization', 'organisation', 'org', 'company', 'entity'];

/**
 * Validate rows from the first sheet (or a CSV).
 *
 * With a header row (e.g. «الاسم» / «الجهة», any order) the columns are found
 * by name. Without one, the layout of judgemiyah.xlsx is assumed: column A is
 * the organization and column B the judge's name; a file with a single column
 * is a list of names.
 */
export function parseJudgeRows(rows: unknown[][]): JudgeImportResult {
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  const judges: ImportedJudge[] = [];

  const isEmpty = (r: unknown[] | undefined) => !r || r.every((c) => cleanCell(c) === '');
  const first = rows.findIndex((r) => !isEmpty(r));
  if (first === -1) {
    return { judges, errors: [{ row: null, message: 'الملف فارغ: لا توجد أي بيانات' }], warnings };
  }

  // The header may sit below a title row: look through the first 10 non-empty rows
  let headerAt = -1;
  let nameCol = -1;
  let orgCol = -1;
  for (let i = first, seen = 0; i < rows.length && seen < 10; i++) {
    if (isEmpty(rows[i])) continue;
    seen++;
    const n = findColumn(rows[i], NAME_HEADERS);
    const o = findColumn(rows[i], ORG_HEADERS);
    if (n !== -1 || o !== -1) { headerAt = i; nameCol = n; orgCol = o; break; }
  }
  let dataStart = headerAt + 1;

  if (headerAt === -1) {
    dataStart = first;
    const twoColumns = rows.slice(first).some((r) => r && cleanCell(r[1]) !== '');
    if (twoColumns) {
      orgCol = 0;
      nameCol = 1;
      warnings.push({ row: first + 1, message: 'لم يتم العثور على عناوين الأعمدة، تم اعتبار العمود الأول الجهة والعمود الثاني اسم المحكم' });
    } else {
      nameCol = 0;
      orgCol = -1;
      warnings.push({ row: first + 1, message: 'لم يتم العثور على عناوين الأعمدة، تم اعتبار العمود الأول اسم المحكم' });
    }
  } else if (nameCol === -1) {
    return { judges, errors: [{ row: headerAt + 1, message: 'عمود "اسم المحكم" غير موجود في سطر العناوين' }], warnings };
  }

  const seenNames = new Map<string, number>();
  for (let i = dataStart; i < rows.length; i++) {
    const r = rows[i];
    if (isEmpty(r)) continue;
    const rowNo = i + 1;
    const name = cleanCell(r[nameCol]);
    const organization = orgCol === -1 ? '' : cleanCell(r[orgCol]);

    if (!name) { errors.push({ row: rowNo, message: 'اسم المحكم فارغ' }); continue; }
    if (name.length > JUDGE_IMPORT_LIMITS.maxNameLength) {
      errors.push({ row: rowNo, message: `اسم المحكم أطول من ${JUDGE_IMPORT_LIMITS.maxNameLength} حرفاً` });
      continue;
    }
    if (organization.length > JUDGE_IMPORT_LIMITS.maxOrganizationLength) {
      errors.push({ row: rowNo, message: `اسم الجهة أطول من ${JUDGE_IMPORT_LIMITS.maxOrganizationLength} حرفاً` });
      continue;
    }
    const nk = nameKey(name);
    const dupOf = seenNames.get(nk);
    if (dupOf !== undefined) {
      errors.push({ row: rowNo, message: `اسم المحكم "${name}" مكرر (ورد أيضاً في السطر ${dupOf})` });
      continue;
    }
    seenNames.set(nk, rowNo);
    judges.push({ name, organization: organization || null, row: rowNo });
  }

  if (judges.length === 0 && errors.length === 0) {
    errors.push({ row: null, message: 'لا توجد أسماء محكمين في الملف' });
  }
  if (judges.length > JUDGE_IMPORT_LIMITS.maxJudges) {
    errors.push({ row: null, message: `عدد المحكمين (${judges.length}) أكبر من الحد المسموح ${JUDGE_IMPORT_LIMITS.maxJudges}` });
  }

  return { judges, errors, warnings };
}

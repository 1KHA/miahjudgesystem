import { useRef, useState } from 'react';
import {
  FileSpreadsheet, Upload, AlertCircle, AlertTriangle, CheckCircle2, Loader2, X, Save
} from 'lucide-react';
import { parseCsv, nameKey } from '../lib/teamImport';
import { parseJudgeRows, JUDGE_IMPORT_LIMITS, type JudgeImportResult } from '../lib/judgeImport';
import { upsertRosterJudges } from '../lib/supabaseService';
import type { RosterJudge } from '../types';

interface Props {
  /** The current roster, in its order (to label rows as new vs. update and keep the rest). */
  existing: RosterJudge[];
  /** Called after a successful save. */
  onSaved: () => void | Promise<void>;
}

const ACCEPT = [
  '.xlsx', '.csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv', 'text/comma-separated-values',
].join(',');

const MAX_SHOWN_ISSUES = 15;

type Phase = 'idle' | 'reading' | 'preview' | 'saving' | 'saved';

/**
 * Import judge names (+ organization) from an Excel (.xlsx) or CSV file.
 * Parsed and validated in the browser; nothing is written until the admin
 * confirms, then everything is saved in ONE request. The file's names come
 * first, in file order; names on the roster but not in the file are kept,
 * after them, in their current order.
 */
export default function JudgeImportPanel({ existing: roster, onSaved }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState<JudgeImportResult | null>(null);
  const [fileError, setFileError] = useState('');
  const [savedCount, setSavedCount] = useState(0);

  const existing = new Set(roster.map((j) => nameKey(j.name)));

  const reset = () => {
    setPhase('idle');
    setResult(null);
    setFileError('');
    setFileName('');
    if (inputRef.current) inputRef.current.value = '';
  };

  const readRows = async (file: File): Promise<unknown[][]> => {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.xls')) throw new Error('صيغة xls القديمة غير مدعومة. افتح الملف في Excel واحفظه بصيغة xlsx');
    if (lower.endsWith('.numbers')) throw new Error('ملفات Numbers غير مدعومة. من Numbers: مشاركة ثم تصدير ثم Excel');
    if (lower.endsWith('.csv') || file.type === 'text/csv') return parseCsv(await file.text());
    // .xlsx: load the reader only now, so judges never download it
    const { readSheet } = await import('read-excel-file/browser');
    try {
      return (await readSheet(file)) as unknown[][];
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'XLS_FILE_NOT_SUPPORTED') throw new Error('صيغة xls القديمة غير مدعومة. احفظ الملف بصيغة xlsx', { cause: e });
      throw new Error('تعذر قراءة الملف. تأكد أنه ملف Excel ‏(.xlsx) أو CSV صالح', { cause: e });
    }
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    setFileError('');
    setResult(null);
    if (file.size > JUDGE_IMPORT_LIMITS.maxFileBytes) {
      setFileError('حجم الملف أكبر من 2 ميجابايت. ملف المحكمين يكون عادة أقل من 50 كيلوبايت');
      setPhase('preview');
      return;
    }
    setPhase('reading');
    try {
      setResult(parseJudgeRows(await readRows(file)));
    } catch (e) {
      setFileError((e as Error).message);
    }
    setPhase('preview');
  };

  const handleSave = async () => {
    if (!result || result.errors.length > 0 || result.judges.length === 0) return;
    setPhase('saving');
    try {
      // A name matching an existing one (ignoring spacing / Latin case) keeps the
      // existing spelling, so the save updates that judge instead of adding a twin
      const canonical = new Map(roster.map((j) => [nameKey(j.name), j.name]));
      const rows = result.judges.map((j) => ({ name: canonical.get(nameKey(j.name)) ?? j.name, organization: j.organization }));
      const inFile = new Set(result.judges.map((j) => nameKey(j.name)));
      const rest = [...roster]
        .sort((a, b) => a.display_order - b.display_order)
        .filter((j) => !inFile.has(nameKey(j.name)))
        .map((j) => ({ name: j.name, organization: j.organization }));
      await upsertRosterJudges([...rows, ...rest]);
      setSavedCount(rows.length);
      await onSaved();
      setResult(null);
      setPhase('saved');
      if (inputRef.current) inputRef.current.value = '';
    } catch (e) {
      console.error('Error saving judges:', e);
      setFileError(`تعذر حفظ المحكمين، لم يُحفظ أي شيء. ${(e as Error).message ?? ''}`);
      setPhase('preview');
    }
  };

  const errors = result?.errors ?? [];
  const warnings = result?.warnings ?? [];
  const newCount = result ? result.judges.filter((j) => !existing.has(nameKey(j.name))).length : 0;
  const updateCount = result ? result.judges.length - newCount : 0;
  const canSave = Boolean(result) && errors.length === 0 && (result?.judges.length ?? 0) > 0 && !fileError;

  return (
    <div className="panel panel--muted mb-5 upload-panel">
      <div className="upload-panel__head">
        <div>
          <div className="panel-title"><FileSpreadsheet /> استيراد المحكمين من ملف Excel</div>
          <p className="text-xs text-secondary">
            العمود الأول الجهة والعمود الثاني اسم المحكم (مثل ملف judgemiyah.xlsx)، أو صف عناوين فيه «الاسم» و«الجهة». صيغة xlsx أو csv.
          </p>
        </div>
      </div>

      <input
        ref={inputRef}
        id="judgesFile"
        type="file"
        accept={ACCEPT}
        className="upload-panel__input"
        onChange={(e) => handleFile(e.target.files?.[0])}
      />
      {(phase === 'idle' || phase === 'saved') && (
        <label htmlFor="judgesFile" className="btn btn-primary btn-block upload-panel__pick">
          <Upload />
          اختيار ملف المحكمين
        </label>
      )}

      {phase === 'saved' && (
        <div className="alert alert-success mt-3 mb-0">
          <CheckCircle2 />
          <span>تم حفظ {savedCount} محكم في القائمة.</span>
        </div>
      )}

      {phase === 'reading' && (
        <div className="upload-panel__status"><Loader2 className="spin" /> جاري قراءة {fileName}...</div>
      )}

      {(phase === 'preview' || phase === 'saving') && (
        <div className="upload-preview">
          <div className="upload-preview__file">
            <FileSpreadsheet />
            <span className="fw-600">{fileName}</span>
            <button className="icon-btn" onClick={reset} title="إلغاء" aria-label="إلغاء"><X /></button>
          </div>

          {fileError && (
            <div className="alert alert-danger" role="alert"><AlertCircle /><span>{fileError}</span></div>
          )}

          {result && (
            <>
              <div className="upload-preview__summary">
                <span className="badge badge-primary">{result.judges.length} محكم</span>
                {newCount > 0 && <span className="badge badge-success">{newCount} جديد</span>}
                {updateCount > 0 && <span className="badge badge-warning">{updateCount} موجود (تُحدَّث جهته وترتيبه)</span>}
              </div>
              <p className="text-xs text-secondary mb-2">
                تظهر أسماء الملف أولاً بترتيبه، ويبقى باقي المحكمين في القائمة بعدها. لا يُحذف أحد.
              </p>

              {errors.length > 0 && (
                <div className="alert alert-danger" role="alert">
                  <AlertCircle />
                  <div>
                    <div className="fw-700 mb-2">يوجد {errors.length} خطأ في الملف. صححها ثم ارفع الملف مرة أخرى:</div>
                    <ul className="upload-preview__issues">
                      {errors.slice(0, MAX_SHOWN_ISSUES).map((e, i) => (
                        <li key={i}>{e.row ? `السطر ${e.row}: ` : ''}{e.message}</li>
                      ))}
                      {errors.length > MAX_SHOWN_ISSUES && <li>و{errors.length - MAX_SHOWN_ISSUES} أخطاء أخرى</li>}
                    </ul>
                  </div>
                </div>
              )}

              {warnings.map((w, i) => (
                <div key={i} className="alert alert-warning"><AlertTriangle /><span>{w.message}</span></div>
              ))}

              {result.judges.length > 0 && (
                <div className="table-wrap upload-preview__table">
                  <table className="leaderboard-table">
                    <thead>
                      <tr>
                        <th className="num" style={{ width: '56px' }}>السطر</th>
                        <th>اسم المحكم</th>
                        <th>الجهة</th>
                        <th style={{ width: '80px' }}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.judges.map((j) => (
                        <tr key={j.row}>
                          <td className="num text-secondary">{j.row}</td>
                          <td className="fw-600">{j.name}</td>
                          <td className="text-secondary">{j.organization ?? '—'}</td>
                          <td>
                            {existing.has(nameKey(j.name))
                              ? <span className="badge badge-warning">تحديث</span>
                              : <span className="badge badge-success">جديد</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          <div className="flex gap-2 mt-3">
            <button className="btn btn-primary flex-1" onClick={handleSave} disabled={!canSave || phase === 'saving'}>
              {phase === 'saving' ? <Loader2 className="spin" /> : <Save />}
              {phase === 'saving' ? 'جاري الحفظ...' : `حفظ ${result?.judges.length ?? 0} محكم`}
            </button>
            <label htmlFor="judgesFile" className="btn btn-secondary">
              <Upload />
              ملف آخر
            </label>
          </div>
        </div>
      )}
    </div>
  );
}

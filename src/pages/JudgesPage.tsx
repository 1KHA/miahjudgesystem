import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight, Users, UserPlus, Pencil, Trash2, Save, X, Loader2, AlertCircle, CheckCircle2, Info
} from 'lucide-react';
import BrandHeader from '../components/BrandHeader';
import JudgeImportPanel from '../components/JudgeImportPanel';
import {
  getJudgeRoster, addRosterJudge, updateRosterJudge, deleteRosterJudge
} from '../lib/supabaseService';
import { cleanCell, nameKey } from '../lib/teamImport';
import { JUDGE_IMPORT_LIMITS } from '../lib/judgeImport';
import type { RosterJudge } from '../types';

type Notice = { kind: 'success' | 'danger'; text: string } | null;

/**
 * Admin page for the judge roster: the names judges pick from (dropdown) when
 * they join a session. Add, edit, delete, or import them from Excel.
 */
export default function JudgesPage() {
  const navigate = useNavigate();
  const [roster, setRoster] = useState<RosterJudge[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState<Notice>(null);

  const [newName, setNewName] = useState('');
  const [newOrg, setNewOrg] = useState('');
  const [adding, setAdding] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editOrg, setEditOrg] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const rows = await getJudgeRoster();
      setRoster(rows);
      setLoadError('');
    } catch (e) {
      console.error('Error loading judges:', e);
      setLoadError('تعذر تحميل قائمة المحكمين. تحقق من الاتصال وأعد تحميل الصفحة');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /** Validates a name/organization pair; returns an error message or null. */
  const problem = (name: string, org: string, exceptId: string | null): string | null => {
    if (!name) return 'يرجى إدخال اسم المحكم';
    if (name.length > JUDGE_IMPORT_LIMITS.maxNameLength) return `اسم المحكم أطول من ${JUDGE_IMPORT_LIMITS.maxNameLength} حرفاً`;
    if (org.length > JUDGE_IMPORT_LIMITS.maxOrganizationLength) return `اسم الجهة أطول من ${JUDGE_IMPORT_LIMITS.maxOrganizationLength} حرفاً`;
    const twin = roster.find((j) => j.id !== exceptId && nameKey(j.name) === nameKey(name));
    if (twin) return `الاسم «${twin.name}» موجود مسبقاً في القائمة`;
    return null;
  };

  const handleAdd = async () => {
    const name = cleanCell(newName);
    const org = cleanCell(newOrg);
    const err = problem(name, org, null);
    if (err) { setNotice({ kind: 'danger', text: err }); return; }
    setAdding(true);
    setNotice(null);
    try {
      const nextOrder = roster.reduce((m, j) => Math.max(m, j.display_order), -1) + 1;
      const row = await addRosterJudge({ name, organization: org || null, display_order: nextOrder });
      setRoster((r) => [...r, row]);
      setNewName('');
      setNewOrg('');
      setNotice({ kind: 'success', text: `تمت إضافة «${row.name}»` });
    } catch (e) {
      setNotice({ kind: 'danger', text: (e as Error).message });
    } finally {
      setAdding(false);
    }
  };

  const startEdit = (j: RosterJudge) => {
    setEditingId(j.id);
    setEditName(j.name);
    setEditOrg(j.organization ?? '');
    setNotice(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName('');
    setEditOrg('');
  };

  const handleSaveEdit = async (j: RosterJudge) => {
    const name = cleanCell(editName);
    const org = cleanCell(editOrg);
    const err = problem(name, org, j.id);
    if (err) { setNotice({ kind: 'danger', text: err }); return; }
    setBusyId(j.id);
    try {
      const row = await updateRosterJudge(j.id, { name, organization: org || null });
      setRoster((r) => r.map((x) => (x.id === j.id ? row : x)));
      cancelEdit();
      setNotice({ kind: 'success', text: `تم حفظ التعديل على «${row.name}»` });
    } catch (e) {
      setNotice({ kind: 'danger', text: (e as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (j: RosterJudge) => {
    if (!window.confirm(`حذف «${j.name}» من قائمة المحكمين؟\nلن يظهر اسمه في القائمة بعد الآن، ولن تُحذف تقييماته المحفوظة.`)) return;
    setBusyId(j.id);
    setNotice(null);
    try {
      await deleteRosterJudge(j.id);
      setRoster((r) => r.filter((x) => x.id !== j.id));
      if (editingId === j.id) cancelEdit();
      setNotice({ kind: 'success', text: `تم حذف «${j.name}» من القائمة` });
    } catch (e) {
      setNotice({ kind: 'danger', text: (e as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="app-shell">
      <BrandHeader title="إدارة المحكمين">
        <button className="btn btn-sm btn-pill btn-on-blue" onClick={() => navigate('/host')}>
          <ArrowRight />
          العودة للإدارة
        </button>
      </BrandHeader>

      <div className="container">
        <div className="page-head">
          <div>
            <h1>إدارة المحكمين</h1>
            <p>أضف المحكمين وعدّل أسماءهم وجهاتهم. يختار المحكم اسمه من قائمة منسدلة عند الانضمام لأي جلسة.</p>
          </div>
        </div>

        <div className="card mb-5">
          <div className="card-header">
            <div className="card-title">
              <div className="card-icon"><UserPlus /></div>
              <span>إضافة محكم</span>
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'flex-end' }}>
            <div style={{ flex: 2, minWidth: '200px' }}>
              <label htmlFor="newJudgeName">اسم المحكم</label>
              <input
                id="newJudgeName"
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
                placeholder="مثال: م. محمد القحطاني"
                maxLength={JUDGE_IMPORT_LIMITS.maxNameLength}
                autoComplete="off"
              />
            </div>
            <div style={{ flex: 2, minWidth: '200px' }}>
              <label htmlFor="newJudgeOrg">الجهة (اختياري)</label>
              <input
                id="newJudgeOrg"
                type="text"
                value={newOrg}
                onChange={(e) => setNewOrg(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
                placeholder="مثال: تحلية المياه"
                maxLength={JUDGE_IMPORT_LIMITS.maxOrganizationLength}
                autoComplete="off"
              />
            </div>
            <button className="btn btn-primary" onClick={handleAdd} disabled={adding || loading}>
              {adding ? <Loader2 className="spin" /> : <UserPlus />}
              {adding ? 'جاري الإضافة...' : 'إضافة'}
            </button>
          </div>
        </div>

        <JudgeImportPanel existing={roster} onSaved={load} />

        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <div className="card-icon"><Users /></div>
              <span>قائمة المحكمين ({roster.length})</span>
            </div>
            <span className="text-xs text-secondary">بهذا الترتيب تظهر للمحكمين</span>
          </div>

          {notice && (
            <div className={`alert alert-${notice.kind}`} role={notice.kind === 'danger' ? 'alert' : 'status'}>
              {notice.kind === 'danger' ? <AlertCircle /> : <CheckCircle2 />}
              <span>{notice.text}</span>
            </div>
          )}

          {loading ? (
            <div className="loading-screen" style={{ minHeight: '140px' }}>
              <div className="spinner" />
              <div>جاري التحميل...</div>
            </div>
          ) : loadError ? (
            <div className="alert alert-danger" role="alert"><AlertCircle /><span>{loadError}</span></div>
          ) : roster.length === 0 ? (
            <div className="empty-state">
              <Users />
              <h3>لا يوجد محكمون في القائمة</h3>
              <p>أضف محكماً أو استورد ملف Excel. بدون قائمة يكتب المحكم اسمه بنفسه.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="leaderboard-table">
                <thead>
                  <tr>
                    <th className="num" style={{ width: '48px' }}>#</th>
                    <th>اسم المحكم</th>
                    <th>الجهة</th>
                    <th style={{ width: '190px' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {roster.map((j, i) => {
                    const editing = editingId === j.id;
                    const busy = busyId === j.id;
                    return (
                      <tr key={j.id}>
                        <td className="num text-secondary">{i + 1}</td>
                        {editing ? (
                          <>
                            <td>
                              <input
                                aria-label="اسم المحكم"
                                type="text"
                                value={editName}
                                onChange={(e) => setEditName(e.target.value)}
                                onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveEdit(j); if (e.key === 'Escape') cancelEdit(); }}
                                maxLength={JUDGE_IMPORT_LIMITS.maxNameLength}
                                autoFocus
                              />
                            </td>
                            <td>
                              <input
                                aria-label="الجهة"
                                type="text"
                                value={editOrg}
                                onChange={(e) => setEditOrg(e.target.value)}
                                onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveEdit(j); if (e.key === 'Escape') cancelEdit(); }}
                                maxLength={JUDGE_IMPORT_LIMITS.maxOrganizationLength}
                              />
                            </td>
                            <td>
                              <div className="flex gap-2">
                                <button className="btn btn-primary btn-sm" onClick={() => handleSaveEdit(j)} disabled={busy}>
                                  {busy ? <Loader2 className="spin" /> : <Save />}
                                  حفظ
                                </button>
                                <button className="btn btn-ghost btn-sm" onClick={cancelEdit} disabled={busy}>
                                  <X />
                                  إلغاء
                                </button>
                              </div>
                            </td>
                          </>
                        ) : (
                          <>
                            <td className="fw-600">{j.name}</td>
                            <td className="text-secondary">{j.organization ?? '—'}</td>
                            <td>
                              <div className="flex gap-2">
                                <button className="btn btn-secondary btn-sm" onClick={() => startEdit(j)} disabled={busy || editingId !== null}>
                                  <Pencil />
                                  تعديل
                                </button>
                                <button className="btn btn-danger btn-sm" onClick={() => handleDelete(j)} disabled={busy}>
                                  {busy ? <Loader2 className="spin" /> : <Trash2 />}
                                  حذف
                                </button>
                              </div>
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="alert alert-info mt-4 mb-0">
            <Info />
            <span>
              تعديل الاسم أو حذفه لا يغيّر التقييمات المحفوظة. المحكم الذي انضم لجلسة جارية بالاسم القديم يبقى بالاسم القديم في تلك الجلسة،
              لذلك يُفضَّل تعديل الأسماء قبل بدء التحكيم.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

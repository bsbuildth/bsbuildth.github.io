import { useCallback, useEffect, useMemo, useState } from 'react';
import { auth } from '../firebase/config';
import {
  approveAttendanceOvertime, callAttendancePortal, createMissingAttendanceReview, getAttendancePortalSettings,
  listAttendanceDays, listAttendanceEmployees, listAttendancePayrollRange, listAttendanceScans,
  reviewAttendanceDay, saveAttendanceEmployee, saveAttendancePortalKey, summarizeAttendanceDays,
  summarizeAttendancePayroll, todayBangkok,
} from '../firebase/attendance';
import './Attendance.css';

const statusLabels = {
  present: 'ปกติ', late: 'มาสาย', half_day: 'ขาดครึ่งวัน', absent: 'ขาดงาน',
  needs_more_info: 'ขอตรวจเพิ่ม', pending: 'รอตรวจ', reviewed: 'ตรวจแล้ว',
};
const statusClass = value => ({ present: 'good', late: 'late', half_day: 'warning', absent: 'absent', needs_more_info: 'review', pending: 'review' })[value] || 'neutral';
const getTime = value => {
  const date = value?.toDate?.() || (value ? new Date(value) : null);
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' }) : '—';
};
const getBangkokDay = value => {
  const date = value?.toDate?.() || (value ? new Date(value) : null);
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', year: 'numeric' }) : '—';
};
const bangkokMinuteOfDay = () => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  return Number(parts.find(item => item.type === 'hour')?.value || 0) * 60 + Number(parts.find(item => item.type === 'minute')?.value || 0);
};

function newPortalKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function statusForDay(day) {
  if (day.reviewedStatus && day.reviewedStatus !== 'needs_more_info') return { label: statusLabels[day.reviewedStatus] || day.reviewedStatus, className: statusClass(day.reviewedStatus), final: true };
  if (day.reviewedStatus === 'needs_more_info') return { label: 'ขอตรวจเพิ่ม · รอตรวจ', className: statusClass(day.reviewedStatus), final: false };
  const suggestion = day.suggestedStatus || (day.firstCheckInAt ? 'present' : 'pending');
  return { label: `${statusLabels[suggestion] || suggestion} · รอตรวจ`, className: statusClass(suggestion), final: false };
}

export default function AttendanceAdmin() {
  const [section, setSection] = useState('today');
  const [day, setDay] = useState(todayBangkok());
  const [employees, setEmployees] = useState([]);
  const [days, setDays] = useState([]);
  const [scans, setScans] = useState([]);
  const [portal, setPortal] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(null);
  const [employeeName, setEmployeeName] = useState('');
  const [dailyRate, setDailyRate] = useState('0');
  const [otRatePerHour, setOtRatePerHour] = useState('0');
  const [evidence, setEvidence] = useState(null);
  const [payrollFrom, setPayrollFrom] = useState(() => `${todayBangkok().slice(0, 8)}01`);
  const [payrollTo, setPayrollTo] = useState(todayBangkok);
  const [payrollRows, setPayrollRows] = useState([]);
  const [payrollLoading, setPayrollLoading] = useState(false);
  const [otHoursDraft, setOtHoursDraft] = useState({});

  const load = useCallback(async () => {
    try {
      const [staff, records, events, portalSettings] = await Promise.all([
        listAttendanceEmployees(), listAttendanceDays(day), listAttendanceScans(day), getAttendancePortalSettings(),
      ]);
      setEmployees(staff.sort((a, b) => String(a.name).localeCompare(String(b.name), 'th')));
      setDays(summarizeAttendanceDays(staff, events, records, day));
      setScans(events);
      setPortal(portalSettings);
    } catch (cause) {
      setError(cause.message || 'โหลดข้อมูลไม่สำเร็จ');
    } finally { setLoading(false); }
  }, [day]);

  const loadPayroll = useCallback(async () => {
    if (!payrollFrom || !payrollTo || payrollFrom > payrollTo) return;
    setPayrollLoading(true);
    try {
      const [staff, records] = await Promise.all([
        listAttendanceEmployees(), listAttendancePayrollRange(payrollFrom, payrollTo),
      ]);
      setPayrollRows(summarizeAttendancePayroll(staff.filter(item => item.active !== false), records.scans, records.reviews, payrollFrom, payrollTo));
    } catch (cause) { setError(cause.message || 'โหลดสรุปค่าแรงไม่สำเร็จ'); }
    finally { setPayrollLoading(false); }
  }, [payrollFrom, payrollTo]);

  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  useEffect(() => { if (section === 'payroll') void loadPayroll(); }, [section, loadPayroll]);

  const dayByEmployeeId = useMemo(() => new Map(days.map(item => [item.employeeId, item])), [days]);
  const activeEmployees = employees.filter(item => item.active !== false);
  const stats = useMemo(() => ({
    total: activeEmployees.length,
    checked: days.filter(item => item.firstCheckInAt).length,
    review: days.filter(item => !item.reviewedStatus && (item.scans.length || item.missingScan)).length,
    notChecked: activeEmployees.filter(item => !dayByEmployeeId.get(item.id)?.scans.length).length,
  }), [activeEmployees, days, dayByEmployeeId]);

  const saveEmployee = async event => {
    event.preventDefault();
    setBusy(true); setError(''); setNotice('');
    try {
      await saveAttendanceEmployee({ id: editing?.id, name: employeeName, active: editing?.active !== false, dailyRate, otRatePerHour });
      setEditing(null); setEmployeeName(''); setDailyRate('0'); setOtRatePerHour('0'); setNotice('บันทึกข้อมูลพนักงานแล้ว'); await load();
    } catch (cause) { setError(cause.message || 'บันทึกพนักงานไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const editEmployee = employee => {
    setEditing(employee); setEmployeeName(employee.name || '');
    setDailyRate(String(employee.dailyRate ?? 0)); setOtRatePerHour(String(employee.otRatePerHour ?? 0));
    setSection('employees'); window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const toggleEmployee = async employee => {
    setBusy(true); setError('');
    try {
      await saveAttendanceEmployee({ id: employee.id, name: employee.name, active: employee.active === false, dailyRate: employee.dailyRate || 0, otRatePerHour: employee.otRatePerHour || 0 });
      await load(); setNotice(employee.active === false ? 'เปิดรายชื่อพนักงานแล้ว' : 'ปิดรายชื่อพนักงานแล้ว');
    } catch (cause) { setError(cause.message || 'เปลี่ยนสถานะไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const saveOvertimeHours = async (event, item) => {
    event.preventDefault();
    setBusy(true); setError(''); setNotice('');
    try {
      const hours = otHoursDraft[item.id] ?? String(item.overtimeHoursApproved ?? 0);
      await approveAttendanceOvertime(item, hours, auth.currentUser?.email);
      await load(); setNotice('บันทึกและยืนยันชั่วโมง OT แล้ว');
      if (section === 'payroll') await loadPayroll();
    } catch (cause) { setError(cause.message || 'บันทึก OT ไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const exportPayroll = () => {
    const rows = [['ชื่อพนักงาน', 'ค่าแรง/วัน', 'วันเต็ม', 'ครึ่งวัน', 'ขาดงาน', 'OT ชั่วโมง', 'อัตรา OT/ชม.', 'ค่าแรง', 'ค่า OT', 'รวม', 'วันรอตรวจ'],
      ...payrollRows.map(item => [item.employeeName, item.dailyRate, item.fullDays, item.halfDays, item.absentDays, item.overtimeHours, item.otRatePerHour, item.regularPay, item.overtimePay, item.totalPay, item.pendingDays])];
    const csv = `\uFEFF${rows.map(row => row.map(value => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',')).join('\r\n')}`;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `ค่าแรง-${payrollFrom}-${payrollTo}.csv`;
    document.body.append(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  };

  const createPortalLink = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      await saveAttendancePortalKey(newPortalKey());
      await load(); setNotice('สร้างลิงก์พนักงานใหม่แล้ว ลิงก์เก่าจะใช้ไม่ได้');
    } catch (cause) { setError(cause.message || 'สร้างลิงก์ไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const disablePortal = async () => {
    setBusy(true); setError(''); setNotice('');
    try { await saveAttendancePortalKey(''); await load(); setNotice('ปิดลิงก์เช็คเวลาพนักงานแล้ว'); }
    catch (cause) { setError(cause.message || 'ปิดลิงก์ไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const portalUrl = portal?.enabled && portal?.accessKey
    ? `${window.location.origin}/employee/clock?key=${encodeURIComponent(portal.accessKey)}` : '';

  const copyPortalLink = async () => {
    try { await navigator.clipboard.writeText(portalUrl); setNotice('คัดลอกลิงก์แล้ว ส่งให้พนักงานทาง LINE ได้เลย'); }
    catch { setNotice(portalUrl); }
  };

  const reviewDay = async (item, status) => {
    setBusy(true); setError(''); setNotice('');
    try { await reviewAttendanceDay(item, status, auth.currentUser?.email); await load(); setNotice('บันทึกผลตรวจแล้ว'); }
    catch (cause) { setError(cause.message || 'บันทึกผลตรวจไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const flagMissing = async employee => {
    setBusy(true); setError(''); setNotice('');
    try { await createMissingAttendanceReview(employee, day); await load(); setNotice(`เปิดรายการรอตรวจขาดงานของ ${employee.name} แล้ว`); }
    catch (cause) { setError(cause.message || 'เปิดรายการตรวจไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const openEvidence = scan => setEvidence(scan);

  return <main className="attendance-admin">
    <header className="attendance-admin-header">
      <div><a href="/admin">← กลับหน้าทำงาน</a><span>ระบบบันทึกเวลา</span><h1>เวลาเข้างานช่าง</h1><p>ตรวจเวลาและรายการที่ต้องยืนยัน ก่อนนำไปใช้สรุปค่าแรง</p></div>
      <button className="attendance-refresh" onClick={load} disabled={loading || busy}>{loading ? 'กำลังโหลด…' : '↻ โหลดข้อมูลใหม่'}</button>
    </header>

    {(error || notice) && <div className={`attendance-alert ${error ? 'is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}<button onClick={() => { setError(''); setNotice(''); }} aria-label="ปิดข้อความ">×</button></div>}

    <nav className="attendance-tabs" aria-label="เมนูระบบเช็คเวลา">
      <button className={section === 'today' ? 'active' : ''} onClick={() => setSection('today')}>สรุปเวลา</button>
      <button className={section === 'employees' ? 'active' : ''} onClick={() => { setSection('employees'); setEditing(null); setEmployeeName(''); setDailyRate('0'); setOtRatePerHour('0'); }}>พนักงาน</button>
      <button className={section === 'link' ? 'active' : ''} onClick={() => setSection('link')}>ลิงก์พนักงาน</button>
      <button className={section === 'payroll' ? 'active' : ''} onClick={() => setSection('payroll')}>ค่าแรงและ OT</button>
    </nav>

    {section === 'today' && <>
      <section className="attendance-policy" aria-label="กติกาเวลา">
        <div><b>เช็คอิน</b><span>06:00–13:00 · ครั้งแรกของวัน</span></div>
        <div><b>มาสาย</b><span>08:00–08:30</span></div>
        <div><b>ขาดครึ่งวัน</b><span>หลัง 08:30 ถึง 13:00</span></div>
        <div><b>เช็คเอาต์</b><span>16:30–22:00 · ใช้เวลาสแกนครั้งสุดท้าย</span></div>
      </section>
      <section className="attendance-stats">
        <article><small>พนักงานที่เปิดใช้งาน</small><b>{stats.total}</b></article>
        <article><small>มีเวลาเข้างาน</small><b>{stats.checked}</b></article>
        <article><small>รอตรวจสอบ</small><b>{stats.review}</b></article>
        <article><small>ยังไม่มีรายการสแกน</small><b>{stats.notChecked}</b></article>
      </section>
      <section className="attendance-list-card">
        <header><div><span>ตรวจทีละวัน</span><h2>รายการเช็คเวลา</h2></div><label>วันที่<input type="date" value={day} onChange={event => setDay(event.target.value)} /></label></header>
        <p className="attendance-review-note">ระบบบันทึกเวลาและพิกัด พร้อมเสนอผลเบื้องต้นให้ผู้ดูแลตรวจและยืนยัน</p>
        {loading ? <p className="attendance-empty">กำลังโหลดรายการ…</p> : activeEmployees.length === 0 ? <p className="attendance-empty">ยังไม่มีพนักงาน ไปที่ “พนักงาน” เพื่อเพิ่มรายชื่อก่อน</p> : <div className="attendance-record-list">
          {activeEmployees.map(employee => {
            const item = dayByEmployeeId.get(employee.id);
            const hasActivity = Boolean(item?.scans.length || item?.missingScan || item?.reviewedStatus);
            const result = hasActivity ? statusForDay(item) : { label: 'ยังไม่มีการสแกน', className: 'neutral', final: false };
            return <article className="attendance-record" key={employee.id}>
              <span className="attendance-avatar" aria-hidden="true">{employee.name.slice(0, 1)}</span>
              <div className="attendance-record-main"><b>{employee.name}</b><span className={`attendance-status ${result.className}`}>{result.label}</span><small>เข้า {getTime(item?.firstCheckInAt)} · ออก {getTime(item?.lastCheckOutAt)}</small></div>
              {hasActivity && <div className="attendance-record-actions">
                <div className="attendance-proof-buttons">{[item.firstCheckInScanId, item.lastCheckOutScanId].filter(Boolean).map((scanId, index) => { const scan = scans.find(value => value.id === scanId); return scan ? <button key={scanId} onClick={() => openEvidence(scan)}>{index === 0 ? 'พิกัดเข้า' : 'พิกัดออก'}</button> : null; })}</div>
                {result.final ? <small>ผู้ตรวจ: {item.reviewedBy || 'ผู้ดูแล'}</small> : <select aria-label={`ยืนยันสถานะ ${employee.name}`} value="" disabled={busy} onChange={event => event.target.value && reviewDay(item, event.target.value)}><option value="">ตรวจและยืนยัน…</option><option value="present">ยืนยันปกติ</option><option value="late">ยืนยันมาสาย</option><option value="half_day">ยืนยันขาดครึ่งวัน</option><option value="absent">ยืนยันขาดงาน</option><option value="needs_more_info">ขอตรวจเพิ่ม</option></select>}
                {result.final && <form className="attendance-ot-form" onSubmit={event => saveOvertimeHours(event, item)}><label>OT (ชม.)<input type="number" min="0" max="24" step="0.25" required aria-label={`ชั่วโมง OT ${employee.name}`} value={otHoursDraft[item.id] ?? String(item.overtimeHoursApproved ?? 0)} onChange={event => setOtHoursDraft(current => ({ ...current, [item.id]: event.target.value }))} /></label><button className={item.overtimeApproved ? 'attendance-ot-approved' : ''} disabled={busy}>{busy ? 'กำลังบันทึก…' : item.overtimeApproved ? 'แก้ไข OT' : 'บันทึก OT'}</button></form>}
              </div>}
              {!hasActivity && <div className="attendance-no-scan">{day < todayBangkok() || (day === todayBangkok() && bangkokMinuteOfDay() > 780) ? <><span>ยังไม่สแกน · ควรตรวจขาดงาน</span><button disabled={busy} onClick={() => flagMissing(employee)}>เปิดรายการตรวจ</button></> : 'ยังไม่ลงเวลา'}</div>}
            </article>;
          })}
        </div>}
        {scans.length > 0 && <details className="attendance-scan-history"><summary>ประวัติการสแกนวันนี้ ({scans.length})</summary><div>{scans.map(scan => <button key={scan.id} onClick={() => openEvidence(scan)}><b>{scan.employeeName}</b><span>{getTime(scan.scannedAt)} · {scan.eventType === 'check_in' ? 'สแกนเข้า' : scan.eventType === 'check_out' ? 'สแกนออก' : 'นอกช่วงเวลา'}</span><small>ความแม่นยำตำแหน่ง ±{Math.round(scan.location?.accuracy || 0)} ม.</small></button>)}</div></details>}
      </section>
    </>}

    {section === 'employees' && <section className="attendance-list-card attendance-employees">
      <header><div><span>ทะเบียนทีมงาน</span><h2>{editing ? 'แก้ไขพนักงาน' : 'เพิ่มพนักงาน'}</h2></div></header>
      <form className="attendance-employee-form" onSubmit={saveEmployee}>
        <label className="attendance-name-field">ชื่อพนักงาน<input value={employeeName} onChange={event => setEmployeeName(event.target.value)} maxLength={80} placeholder="เช่น สมชาย ใจดี" required /></label>
        <label className="attendance-name-field">ค่าแรงรายวัน (บาท)<input type="number" min="0" max="1000000" step="0.01" value={dailyRate} onChange={event => setDailyRate(event.target.value)} placeholder="เช่น 500" required /></label>
        <label className="attendance-name-field">ค่า OT ต่อชั่วโมง (บาท)<input type="number" min="0" max="1000000" step="0.01" value={otRatePerHour} onChange={event => setOtRatePerHour(event.target.value)} placeholder="เช่น 90" required /></label>
        <div className="attendance-form-actions"><button className="attendance-primary" disabled={busy}>{busy ? 'กำลังบันทึก…' : editing ? 'บันทึกการแก้ไข' : 'เพิ่มพนักงาน'}</button>{editing && <button type="button" onClick={() => { setEditing(null); setEmployeeName(''); setDailyRate('0'); setOtRatePerHour('0'); }}>ยกเลิก</button>}</div>
      </form>
      <p className="attendance-review-note">กำหนดค่าแรงรายวันและอัตรา OT ให้แต่ละคนได้ รูปพนักงานและภาพใบหน้าจะวางแผนเก็บใน Google Drive ภายหลัง</p>
      <div className="attendance-employee-list">{employees.map(employee => <article key={employee.id} className={employee.active === false ? 'inactive' : ''}><span className="attendance-avatar" aria-hidden="true">{employee.name.slice(0, 1)}</span><div><b>{employee.name}</b><span>{employee.active === false ? 'ปิดใช้งาน' : `ค่าแรง ${Number(employee.dailyRate || 0).toLocaleString('th-TH')} บาท/วัน · OT ${Number(employee.otRatePerHour || 0).toLocaleString('th-TH')} บาท/ชม.`}</span></div><button onClick={() => editEmployee(employee)} disabled={busy}>แก้ไข</button><button onClick={() => toggleEmployee(employee)} disabled={busy}>{employee.active === false ? 'เปิดใช้' : 'ปิดใช้'}</button></article>)}{employees.length === 0 && <p className="attendance-empty">เพิ่มชื่อพนักงาน แล้วส่งลิงก์เช็คเวลาให้ทีม</p>}</div>
    </section>}

    {section === 'payroll' && <section className="attendance-list-card attendance-payroll">
      <header><div><span>คำนวณตามอัตราของแต่ละคน</span><h2>ค่าแรงและ OT</h2></div></header>
      <div className="attendance-payroll-filters"><label>ตั้งแต่วันที่<input type="date" value={payrollFrom} max={payrollTo} onChange={event => setPayrollFrom(event.target.value)} /></label><label>ถึงวันที่<input type="date" value={payrollTo} min={payrollFrom} onChange={event => setPayrollTo(event.target.value)} /></label><button onClick={loadPayroll} disabled={payrollLoading || !payrollFrom || !payrollTo || payrollFrom > payrollTo}>{payrollLoading ? 'กำลังคำนวณ…' : 'คำนวณใหม่'}</button><button onClick={exportPayroll} disabled={!payrollRows.length}>ดาวน์โหลด CSV</button></div>
      <p className="attendance-review-note">คิดค่าแรงเฉพาะวันที่ผู้ดูแลยืนยันสถานะแล้ว: ปกติ/มาสาย = เต็มวัน, ขาดครึ่งวัน = ครึ่งอัตรา, ขาดงาน = 0 บาท · ผู้ดูแลกรอกชั่วโมง OT เองในหน้าสรุปเวลาและกดบันทึกก่อนนำมาคิดเงิน วันที่ไม่มีรายการยังไม่นับเป็นขาดงานจนกว่าจะตรวจยืนยัน</p>
      {payrollLoading ? <p className="attendance-empty">กำลังคำนวณค่าแรง…</p> : payrollRows.length === 0 ? <p className="attendance-empty">ยังไม่มีพนักงานในช่วงวันที่นี้</p> : <div className="attendance-payroll-table-wrap"><table className="attendance-payroll-table"><thead><tr><th>พนักงาน</th><th>วันเต็ม</th><th>ครึ่งวัน</th><th>ขาดงาน</th><th>OT ชม.</th><th>รอตรวจ</th><th>รวมค่าแรง</th></tr></thead><tbody>{payrollRows.map(item => <tr key={item.employeeId}><th>{item.employeeName}<small>{item.dailyRate.toLocaleString('th-TH')} บาท/วัน · OT {item.otRatePerHour.toLocaleString('th-TH')} บาท/ชม.</small></th><td>{item.fullDays}</td><td>{item.halfDays}</td><td>{item.absentDays}</td><td>{item.overtimeHours.toLocaleString('th-TH')}</td><td>{item.pendingDays}</td><td><b>{item.totalPay.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท</b><small>ค่าแรง {item.regularPay.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} + OT {item.overtimePay.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</small></td></tr>)}</tbody></table></div>}
    </section>}

    {section === 'link' && <section className="attendance-list-card attendance-portal-card">
      <span className="attendance-eyebrow">ส่งให้ทีมผ่าน LINE</span><h2>ลิงก์เช็คเวลาพนักงาน</h2>
      <p>พนักงานเปิดลิงก์ เลือกชื่อตัวเอง และกดบันทึก ระบบจะบันทึกเวลาและตำแหน่งมือถือ</p>
      {portalUrl ? <div className="attendance-link-box"><input aria-label="ลิงก์สำหรับพนักงาน" readOnly value={portalUrl}/><button onClick={copyPortalLink}>คัดลอกลิงก์</button></div> : <div className="attendance-link-empty">ยังไม่มีลิงก์ ให้สร้างก่อนส่งให้พนักงาน</div>}
      <div className="attendance-form-actions"><button className="attendance-primary" disabled={busy || activeEmployees.length === 0} onClick={createPortalLink}>{busy ? 'กำลังสร้าง…' : portalUrl ? 'เปลี่ยนลิงก์ใหม่' : 'สร้างลิงก์พนักงาน'}</button>{portalUrl && <button className="attendance-danger-button" disabled={busy} onClick={disablePortal}>ปิดลิงก์</button>}</div>
      {activeEmployees.length === 0 && <p className="attendance-review-note">เพิ่มพนักงานก่อน จึงจะสร้างลิงก์ได้</p>}
      <aside className="attendance-privacy-note"><b>ข้อมูลที่บันทึก</b><span>เฟสนี้บันทึกชื่อ เวลา และพิกัดใน Firebase เท่านั้น ยังไม่มีการถ่ายหรือเก็บรูป และยังไม่มีการยืนยันตัวตนด้วยใบหน้า</span><span>ลิงก์ใช้ร่วมกันได้กับพนักงานทุกคน ผู้ที่มีลิงก์จะเห็นรายชื่อ ควรส่งให้เฉพาะทีมงานและเปลี่ยนลิงก์หากหลุด รูปพนักงาน/ใบหน้าจะวางแผนเก็บใน Google Drive ในเฟสถัดไป</span></aside>
    </section>}

    {evidence && <div className="attendance-modal" role="dialog" aria-modal="true" aria-label="รายละเอียดตำแหน่ง"><section><header><div><b>{evidence.employeeName}</b><span>{getBangkokDay(evidence.scannedAt)} · {getTime(evidence.scannedAt)}</span></div><button onClick={() => setEvidence(null)} aria-label="ปิด">×</button></header><div className="attendance-location-details"><span>ตำแหน่ง: {evidence.location?.latitude?.toFixed?.(5)}, {evidence.location?.longitude?.toFixed?.(5)}</span><span>ความแม่นยำ ±{Math.round(evidence.location?.accuracy || 0)} เมตร</span>{evidence.location && <a href={`https://maps.google.com/?q=${evidence.location.latitude},${evidence.location.longitude}`} target="_blank" rel="noreferrer">เปิดแผนที่</a>}</div></section></div>}
  </main>;
}

export function EmployeeClock() {
  const [accessKey] = useState(() => {
    try { return new URLSearchParams(window.location.search).get('key') || sessionStorage.getItem('bsbuild-attendance-key') || ''; }
    catch { return new URLSearchParams(window.location.search).get('key') || ''; }
  });
  const [employees, setEmployees] = useState([]);
  const [selected, setSelected] = useState(null);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(() => Boolean(accessKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => accessKey ? '' : 'กรุณาเปิดลิงก์เช็คเวลาที่ได้รับจากหัวหน้างาน');

  useEffect(() => {
    const queryKey = new URLSearchParams(window.location.search).get('key') || '';
    if (queryKey) {
      try { sessionStorage.setItem('bsbuild-attendance-key', queryKey); } catch { /* session storage may be disabled */ }
      window.history.replaceState({}, '', window.location.pathname);
    }
    if (!accessKey) return;
    callAttendancePortal({ action: 'directory', accessKey })
      .then(data => setEmployees(data.employees || []))
      .catch(cause => setError(cause.message || 'เปิดรายชื่อพนักงานไม่สำเร็จ'))
      .finally(() => setLoading(false));
  }, [accessKey]);

  const submitScan = async () => {
    if (!selected) { setError('กรุณาเลือกชื่อพนักงานก่อน'); return; }
    if (!navigator.geolocation) { setError('มือถือเครื่องนี้อ่านตำแหน่งไม่ได้'); return; }
    setBusy(true); setError(''); setResult(null);
    try {
      const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }));
      const data = await callAttendancePortal({
        action: 'scan', accessKey, employeeId: selected.id,
        location: { latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy },
      });
      setResult(data);
    } catch (cause) {
      const message = cause?.code === 1 ? 'ยังไม่ได้อนุญาตตำแหน่ง เปิดตำแหน่งมือถือแล้วลองอีกครั้ง' : cause?.code === 3 ? 'อ่านตำแหน่งนานเกินไป กรุณาออกไปที่โล่งแล้วลองอีกครั้ง' : cause.message || 'บันทึกไม่สำเร็จ กรุณาลองใหม่';
      setError(message);
    } finally { setBusy(false); }
  };

  return <main className="employee-clock">
    <header className="employee-clock-header"><span className="employee-clock-logo">BS</span><div><b>BS Build</b><small>บันทึกเวลาเข้างาน</small></div></header>
    {error && <div className="attendance-alert is-error" role="alert">{error}<button onClick={() => setError('')} aria-label="ปิดข้อความ">×</button></div>}
    {result ? <section className="employee-result" role="status"><div className="employee-result-check">✓</div><h1>บันทึกเวลาแล้ว</h1><b>{selected?.name}</b><strong>{result.time} น.</strong><p>{result.message}</p><button className="employee-primary" onClick={() => { setResult(null); setSelected(null); }}>กลับหน้าเลือกชื่อ</button></section> : loading ? <p className="employee-loading">กำลังเปิดรายชื่อ…</p> : !selected ? <section className="employee-select"><span className="employee-step">ขั้นตอนที่ 1</span><h1>เลือกชื่อของคุณ</h1><p>แตะชื่อให้ตรงกับตัวเอง</p><div className="employee-grid">{employees.map(employee => <button key={employee.id} className="employee-card" onClick={() => { setSelected(employee); setError(''); }}><span className="employee-avatar" aria-hidden="true">{employee.name.slice(0, 1)}</span><b>{employee.name}</b></button>)}{employees.length === 0 && <p className="employee-empty">ยังไม่มีรายชื่อพนักงาน กรุณาติดต่อหัวหน้างาน</p>}</div></section> : <section className="employee-scan">
      <button className="employee-change" onClick={() => { setSelected(null); setError(''); }}>← เปลี่ยนชื่อ</button>
      <span className="employee-step">ขั้นตอนที่ 2</span><h1>ใช่คุณหรือไม่?</h1>
      <div className="employee-selected"><span className="employee-avatar" aria-hidden="true">{selected.name.slice(0, 1)}</span><b>{selected.name}</b></div>
      <p>ตรวจชื่อให้ถูกต้อง จากนั้นกดปุ่มด้านล่างและอนุญาตให้ใช้ตำแหน่งมือถือ</p>
      <button className="employee-primary employee-submit" onClick={submitScan} disabled={busy}>{busy ? 'กำลังบันทึกเวลาและตำแหน่ง…' : 'ยืนยันและบันทึกเวลา'}</button>
      <p className="employee-privacy">เฟสนี้ยังไม่มีการถ่ายรูปหรือสแกนใบหน้า ระบบบันทึกชื่อ เวลา และตำแหน่งมือถือเท่านั้น</p>
    </section>}
    <footer className="employee-clock-footer">ไม่แน่ใจหรือมีปัญหา? แจ้งหัวหน้างานก่อนกลับ</footer>
  </main>;
}


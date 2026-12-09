import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { auth } from '../firebase/config';
import {
  callAttendancePortal, createMissingAttendanceReview, getAttendanceEvidenceUrl, getAttendancePortalSettings,
  listAttendanceDays, listAttendanceEmployees, listAttendanceScans,
  reviewAttendanceDay, saveAttendanceEmployee, saveAttendancePortalKey, todayBangkok,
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

function readSmallPortrait(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('อ่านไฟล์รูปไม่สำเร็จ'));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error('เปิดรูปไม่สำเร็จ'));
      image.onload = () => {
        const scale = Math.min(1, 180 / Math.max(image.width, image.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', 0.6);
        if (data.length > 120_000) reject(new Error('รูปใหญ่เกินไป กรุณาเลือกรูปอื่น'));
        else resolve(data);
      };
      image.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function statusForDay(day) {
  if (day.reviewedStatus) return { label: statusLabels[day.reviewedStatus] || day.reviewedStatus, className: statusClass(day.reviewedStatus), final: true };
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
  const [portrait, setPortrait] = useState('');
  const [evidence, setEvidence] = useState(null);
  const [evidenceUrl, setEvidenceUrl] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [staff, records, events, portalSettings] = await Promise.all([
        listAttendanceEmployees(), listAttendanceDays(day), listAttendanceScans(day), getAttendancePortalSettings(),
      ]);
      setEmployees(staff.sort((a, b) => String(a.name).localeCompare(String(b.name), 'th')));
      setDays(records);
      setScans(events);
      setPortal(portalSettings);
    } catch (cause) {
      setError(cause.message || 'โหลดข้อมูลไม่สำเร็จ');
    } finally { setLoading(false); }
  }, [day]);

  useEffect(() => { load(); }, [load]);

  const staffById = useMemo(() => new Map(employees.map(employee => [employee.id, employee])), [employees]);
  const dayByEmployeeId = useMemo(() => new Map(days.map(item => [item.employeeId, item])), [days]);
  const activeEmployees = employees.filter(item => item.active !== false);
  const stats = useMemo(() => ({
    total: activeEmployees.length,
    checked: days.filter(item => item.firstCheckInAt).length,
    review: days.filter(item => !item.reviewedStatus).length,
    notChecked: activeEmployees.filter(item => !dayByEmployeeId.has(item.id)).length,
  }), [activeEmployees, days, dayByEmployeeId]);

  const saveEmployee = async event => {
    event.preventDefault();
    setBusy(true); setError(''); setNotice('');
    try {
      if (!editing && !portrait) throw new Error('กรุณาเลือกรูปพนักงาน');
      await saveAttendanceEmployee({ id: editing?.id, name: employeeName, photoDataUrl: portrait || undefined, active: editing?.active !== false });
      setEditing(null); setEmployeeName(''); setPortrait(''); setNotice('บันทึกข้อมูลพนักงานแล้ว'); await load();
    } catch (cause) { setError(cause.message || 'บันทึกพนักงานไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const editEmployee = employee => {
    setEditing(employee); setEmployeeName(employee.name || ''); setPortrait(employee.photoDataUrl || '');
    setSection('employees'); window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const toggleEmployee = async employee => {
    setBusy(true); setError('');
    try {
      await saveAttendanceEmployee({ id: employee.id, name: employee.name, active: employee.active === false });
      await load(); setNotice(employee.active === false ? 'เปิดรายชื่อพนักงานแล้ว' : 'ปิดรายชื่อพนักงานแล้ว');
    } catch (cause) { setError(cause.message || 'เปลี่ยนสถานะไม่สำเร็จ'); }
    finally { setBusy(false); }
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
    try { await reviewAttendanceDay(item.id, status, auth.currentUser?.email); await load(); setNotice('บันทึกผลตรวจแล้ว'); }
    catch (cause) { setError(cause.message || 'บันทึกผลตรวจไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const flagMissing = async employee => {
    setBusy(true); setError(''); setNotice('');
    try { await createMissingAttendanceReview(employee); await load(); setNotice(`เปิดรายการรอตรวจขาดงานของ ${employee.name} แล้ว`); }
    catch (cause) { setError(cause.message || 'เปิดรายการตรวจไม่สำเร็จ'); }
    finally { setBusy(false); }
  };

  const openEvidence = async scan => {
    setEvidence(scan); setEvidenceUrl('');
    try { setEvidenceUrl(await getAttendanceEvidenceUrl(scan.evidencePath)); }
    catch { setError('เปิดภาพสแกนไม่สำเร็จ'); }
  };

  const scansFor = employeeId => scans.filter(scan => scan.employeeId === employeeId);

  return <main className="attendance-admin">
    <header className="attendance-admin-header">
      <div><a href="/admin">← กลับหน้าทำงาน</a><span>ระบบบันทึกเวลา</span><h1>เวลาเข้างานช่าง</h1><p>ตรวจเวลาและรายการที่ต้องยืนยัน ก่อนนำไปใช้สรุปค่าแรง</p></div>
      <button className="attendance-refresh" onClick={load} disabled={loading || busy}>{loading ? 'กำลังโหลด…' : '↻ โหลดข้อมูลใหม่'}</button>
    </header>

    {(error || notice) && <div className={`attendance-alert ${error ? 'is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}<button onClick={() => { setError(''); setNotice(''); }} aria-label="ปิดข้อความ">×</button></div>}

    <nav className="attendance-tabs" aria-label="เมนูระบบเช็คเวลา">
      <button className={section === 'today' ? 'active' : ''} onClick={() => setSection('today')}>สรุปเวลา</button>
      <button className={section === 'employees' ? 'active' : ''} onClick={() => { setSection('employees'); setEditing(null); setEmployeeName(''); setPortrait(''); }}>พนักงาน</button>
      <button className={section === 'link' ? 'active' : ''} onClick={() => setSection('link')}>ลิงก์พนักงาน</button>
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
        <p className="attendance-review-note">ระบบบันทึกเวลาตามการสแกนและแสดงผลเบื้องต้นเท่านั้น ผู้ดูแลต้องตรวจภาพและยืนยันสถานะก่อนนำไปคำนวณค่าแรง</p>
        {loading ? <p className="attendance-empty">กำลังโหลดรายการ…</p> : activeEmployees.length === 0 ? <p className="attendance-empty">ยังไม่มีพนักงาน ไปที่ “พนักงาน” เพื่อเพิ่มรายชื่อก่อน</p> : <div className="attendance-record-list">
          {activeEmployees.map(employee => {
            const item = dayByEmployeeId.get(employee.id);
            const scansForEmployee = scansFor(employee.id);
            const result = item ? statusForDay(item) : { label: 'ยังไม่มีการสแกน', className: 'neutral', final: false };
            return <article className="attendance-record" key={employee.id}>
              <img src={employee.photoDataUrl || ''} alt="" />
              <div className="attendance-record-main"><b>{employee.name}</b><span className={`attendance-status ${result.className}`}>{result.label}</span><small>เข้า {getTime(item?.firstCheckInAt)} · ออก {getTime(item?.lastCheckOutAt)}</small></div>
              {item && <div className="attendance-record-actions">
                <div className="attendance-proof-buttons">{[item.firstCheckInScanId, item.lastCheckOutScanId].filter(Boolean).map((scanId, index) => { const scan = scans.find(value => value.id === scanId); return scan ? <button key={scanId} onClick={() => openEvidence(scan)}>{index === 0 ? 'ดูภาพเข้า' : 'ดูภาพออก'}</button> : null; })}</div>
                {result.final ? <small>ผู้ตรวจ: {item.reviewedBy || 'ผู้ดูแล'}</small> : <select aria-label={`ยืนยันสถานะ ${employee.name}`} value="" disabled={busy} onChange={event => event.target.value && reviewDay(item, event.target.value)}><option value="">ตรวจและยืนยัน…</option><option value="present">ยืนยันปกติ</option><option value="late">ยืนยันมาสาย</option><option value="half_day">ยืนยันขาดครึ่งวัน</option><option value="absent">ยืนยันขาดงาน</option><option value="needs_more_info">ขอตรวจเพิ่ม</option></select>}
              </div>}
              {!item && <div className="attendance-no-scan">{day < todayBangkok() || (day === todayBangkok() && bangkokMinuteOfDay() > 780) ? <><span>ยังไม่สแกน · ควรตรวจขาดงาน</span><button disabled={busy} onClick={() => flagMissing(employee)}>เปิดรายการตรวจ</button></> : 'ยังไม่ลงเวลา'}</div>}
            </article>;
          })}
        </div>}
        {scans.length > 0 && <details className="attendance-scan-history"><summary>ประวัติการสแกนวันนี้ ({scans.length})</summary><div>{scans.map(scan => <button key={scan.id} onClick={() => openEvidence(scan)}><b>{scan.employeeName}</b><span>{getTime(scan.scannedAt)} · {scan.eventType === 'check_in' ? 'สแกนเข้า' : scan.eventType === 'check_out' ? 'สแกนออก' : 'นอกช่วงเวลา'}</span><small>ความแม่นยำตำแหน่ง ±{Math.round(scan.location?.accuracy || 0)} ม.</small></button>)}</div></details>}
      </section>
    </>}

    {section === 'employees' && <section className="attendance-list-card attendance-employees">
      <header><div><span>ทะเบียนทีมงาน</span><h2>{editing ? 'แก้ไขพนักงาน' : 'เพิ่มพนักงาน'}</h2></div></header>
      <form className="attendance-employee-form" onSubmit={saveEmployee}>
        <label className="attendance-portrait-input">{portrait ? <img src={portrait} alt="รูปพนักงานที่เลือก" /> : <span>＋<small>เลือกรูปพนักงาน</small></span>}<input type="file" accept="image/*" capture="user" onChange={async event => { const file = event.target.files?.[0]; if (!file) return; try { setPortrait(await readSmallPortrait(file)); setError(''); } catch (cause) { setError(cause.message); } }} /></label>
        <label className="attendance-name-field">ชื่อพนักงาน<input value={employeeName} onChange={event => setEmployeeName(event.target.value)} maxLength={80} placeholder="เช่น สมชาย ใจดี" required /></label>
        <div className="attendance-form-actions"><button className="attendance-primary" disabled={busy}>{busy ? 'กำลังบันทึก…' : editing ? 'บันทึกการแก้ไข' : 'เพิ่มพนักงาน'}</button>{editing && <button type="button" onClick={() => { setEditing(null); setEmployeeName(''); setPortrait(''); }}>ยกเลิก</button>}</div>
      </form>
      <p className="attendance-review-note">รูปขนาดย่อจะแสดงให้ผู้ที่มีลิงก์เช็คเวลาเห็นเพื่อเลือกชื่อให้ถูกต้อง รายชื่อและรูปนี้ไม่ใช่ระบบจับคู่ใบหน้าอัตโนมัติ</p>
      <div className="attendance-employee-list">{employees.map(employee => <article key={employee.id} className={employee.active === false ? 'inactive' : ''}><img src={employee.photoDataUrl || ''} alt=""/><div><b>{employee.name}</b><span>{employee.active === false ? 'ปิดใช้งาน' : 'พร้อมเช็คเวลา'}</span></div><button onClick={() => editEmployee(employee)} disabled={busy}>แก้ไข</button><button onClick={() => toggleEmployee(employee)} disabled={busy}>{employee.active === false ? 'เปิดใช้' : 'ปิดใช้'}</button></article>)}{employees.length === 0 && <p className="attendance-empty">เพิ่มชื่อกับรูปพนักงาน แล้วส่งลิงก์เช็คเวลาให้ทีม</p>}</div>
    </section>}

    {section === 'link' && <section className="attendance-list-card attendance-portal-card">
      <span className="attendance-eyebrow">ส่งให้ทีมผ่าน LINE</span><h2>ลิงก์เช็คเวลาพนักงาน</h2>
      <p>พนักงานเปิดลิงก์ เลือกรูปและชื่อ ถ่ายภาพใบหน้า แล้วกดบันทึก ระบบจะบันทึกเวลาและตำแหน่งโดยอัตโนมัติ</p>
      {portalUrl ? <div className="attendance-link-box"><input aria-label="ลิงก์สำหรับพนักงาน" readOnly value={portalUrl}/><button onClick={copyPortalLink}>คัดลอกลิงก์</button></div> : <div className="attendance-link-empty">ยังไม่มีลิงก์ ให้สร้างก่อนส่งให้พนักงาน</div>}
      <div className="attendance-form-actions"><button className="attendance-primary" disabled={busy || activeEmployees.length === 0} onClick={createPortalLink}>{busy ? 'กำลังสร้าง…' : portalUrl ? 'เปลี่ยนลิงก์ใหม่' : 'สร้างลิงก์พนักงาน'}</button>{portalUrl && <button className="attendance-danger-button" disabled={busy} onClick={disablePortal}>ปิดลิงก์</button>}</div>
      {activeEmployees.length === 0 && <p className="attendance-review-note">เพิ่มพนักงานก่อน จึงจะสร้างลิงก์ได้</p>}
      <aside className="attendance-privacy-note"><b>ข้อมูลที่บันทึก</b><span>ภาพสแกนและตำแหน่งจะเก็บใน Firebase ที่ผู้ดูแลเปิดดูได้เท่านั้น ลิงก์นี้ใช้ร่วมกันได้กับพนักงานทุกคน หากลิงก์ถูกส่งต่อ ผู้ที่มีลิงก์จะเห็นรายชื่อและรูปสำหรับเลือก จึงควรส่งให้เฉพาะทีมงานและเปลี่ยนลิงก์หากหลุด</span><span>ระบบยังไม่เปรียบเทียบใบหน้าอัตโนมัติ รายการทุกครั้งจะแสดง “รอตรวจ” ให้ผู้ดูแลตรวจภาพก่อนยืนยันสถานะ</span></aside>
    </section>}

    {evidence && <div className="attendance-modal" role="dialog" aria-modal="true" aria-label="ตรวจภาพสแกน"><section><header><div><b>{evidence.employeeName}</b><span>{getBangkokDay(evidence.scannedAt)} · {getTime(evidence.scannedAt)}</span></div><button onClick={() => { setEvidence(null); setEvidenceUrl(''); }} aria-label="ปิด">×</button></header>{evidenceUrl ? <img src={evidenceUrl} alt={`ภาพสแกนของ ${evidence.employeeName}`} /> : <p>กำลังเปิดภาพ…</p>}<div className="attendance-location-details"><span>ตำแหน่ง: {evidence.location?.latitude?.toFixed?.(5)}, {evidence.location?.longitude?.toFixed?.(5)}</span><span>ความแม่นยำ ±{Math.round(evidence.location?.accuracy || 0)} เมตร</span>{evidence.location && <a href={`https://maps.google.com/?q=${evidence.location.latitude},${evidence.location.longitude}`} target="_blank" rel="noreferrer">เปิดแผนที่</a>}</div></section></div>}
  </main>;
}

export function EmployeeClock() {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const [accessKey, setAccessKey] = useState('');
  const [employees, setEmployees] = useState([]);
  const [selected, setSelected] = useState(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [photo, setPhoto] = useState('');
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let key = new URLSearchParams(window.location.search).get('key') || '';
    if (key) {
      try { sessionStorage.setItem('bsbuild-attendance-key', key); } catch { /* session storage may be disabled */ }
      window.history.replaceState({}, '', window.location.pathname);
    } else {
      try { key = sessionStorage.getItem('bsbuild-attendance-key') || ''; } catch { /* no persisted key */ }
    }
    setAccessKey(key);
    if (!key) { setLoading(false); setError('กรุณาเปิดลิงก์เช็คเวลาที่ได้รับจากหัวหน้างาน'); return; }
    callAttendancePortal({ action: 'directory', accessKey: key })
      .then(data => setEmployees(data.employees || []))
      .catch(cause => setError(cause.message || 'เปิดรายชื่อพนักงานไม่สำเร็จ'))
      .finally(() => setLoading(false));
  }, []);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);
  useEffect(() => () => stopCamera(), [stopCamera]);

  const startCamera = async () => {
    setError(''); setPhoto(''); setResult(null);
    if (!navigator.mediaDevices?.getUserMedia) { setError('มือถือเครื่องนี้เปิดกล้องจากหน้าเว็บไม่ได้ กรุณาลองเปิดด้วย Chrome หรือ Safari'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 640 } } });
      streamRef.current = stream; setCameraOpen(true);
      requestAnimationFrame(() => { if (videoRef.current) videoRef.current.srcObject = stream; });
    } catch { setError('เปิดกล้องไม่สำเร็จ กรุณาอนุญาตการใช้กล้องแล้วลองใหม่'); }
  };

  const captureFace = () => {
    const video = videoRef.current, canvas = canvasRef.current;
    if (!video || !canvas || !video.videoWidth) { setError('กล้องยังไม่พร้อม กรุณารอสักครู่แล้วลองใหม่'); return; }
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', 0.72);
    if (image.length > 700_000) { setError('ภาพใหญ่เกินไป กรุณาถ่ายใหม่'); return; }
    setPhoto(image); setCameraOpen(false); stopCamera(); setError('');
  };

  const submitScan = async () => {
    if (!selected || !photo) { setError('กรุณาเลือกชื่อและถ่ายภาพใบหน้าก่อน'); return; }
    if (!navigator.geolocation) { setError('มือถือเครื่องนี้อ่านตำแหน่งไม่ได้'); return; }
    setBusy(true); setError(''); setResult(null);
    try {
      const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }));
      const data = await callAttendancePortal({
        action: 'scan', accessKey, employeeId: selected.id, photoDataUrl: photo,
        location: { latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy },
      });
      setResult(data); setPhoto('');
    } catch (cause) {
      const message = cause?.code === 1 ? 'ยังไม่ได้อนุญาตตำแหน่ง เปิดตำแหน่งมือถือแล้วลองอีกครั้ง' : cause?.code === 3 ? 'อ่านตำแหน่งนานเกินไป กรุณาออกไปที่โล่งแล้วลองอีกครั้ง' : cause.message || 'บันทึกไม่สำเร็จ กรุณาลองใหม่';
      setError(message);
    } finally { setBusy(false); }
  };

  return <main className="employee-clock">
    <header className="employee-clock-header"><span className="employee-clock-logo">BS</span><div><b>BS Build</b><small>บันทึกเวลาเข้างาน</small></div></header>
    {error && <div className="attendance-alert is-error" role="alert">{error}<button onClick={() => setError('')} aria-label="ปิดข้อความ">×</button></div>}
    {result ? <section className="employee-result" role="status"><div className="employee-result-check">✓</div><h1>ได้รับข้อมูลแล้ว</h1><b>{selected?.name}</b><strong>{result.time} น.</strong><p>{result.message}</p>{result.firstCheckIn && <small>บันทึกเป็นเวลาเข้างานครั้งแรกของวันนี้</small>}{result.latestCheckOut && <small>อัปเดตเวลาออกงานเป็นครั้งล่าสุดของวันนี้</small>}<button className="employee-primary" onClick={() => { setResult(null); setPhoto(''); }}>สแกนอีกครั้ง</button></section> : loading ? <p className="employee-loading">กำลังเปิดรายชื่อ…</p> : !selected ? <section className="employee-select"><span className="employee-step">ขั้นตอนที่ 1</span><h1>เลือกรูปและชื่อของคุณ</h1><p>แตะรูปของตัวเองเพื่อไปต่อ</p><div className="employee-grid">{employees.map(employee => <button key={employee.id} className="employee-card" onClick={() => { setSelected(employee); setError(''); }}><img src={employee.photoDataUrl} alt=""/><b>{employee.name}</b></button>)}{employees.length === 0 && <p className="employee-empty">ยังไม่มีรายชื่อพนักงาน กรุณาติดต่อหัวหน้างาน</p>}</div></section> : <section className="employee-scan">
      <button className="employee-change" onClick={() => { stopCamera(); setCameraOpen(false); setPhoto(''); setSelected(null); setError(''); }}>← เปลี่ยนชื่อ</button>
      <span className="employee-step">ขั้นตอนที่ 2</span><h1>เช็คชื่อให้ถูกต้อง</h1>
      <div className="employee-selected"><img src={selected.photoDataUrl} alt=""/><b>{selected.name}</b></div>
      <p>จัดหน้าให้อยู่กลางกรอบ แล้วถ่ายภาพใบหน้า</p>
      {cameraOpen ? <div className="employee-camera"><video ref={videoRef} autoPlay playsInline muted/><div className="employee-face-frame"/><button className="employee-primary" onClick={captureFace}>ถ่ายภาพใบหน้า</button></div> : photo ? <div className="employee-captured"><img src={photo} alt="ภาพที่ถ่าย"/><div><b>ได้ภาพแล้ว</b><small>ตรวจว่ามองเห็นใบหน้าชัดเจน</small></div><button onClick={startCamera}>ถ่ายใหม่</button></div> : <button className="employee-camera-start" onClick={startCamera}><span>◎</span><b>เปิดกล้องสแกนใบหน้า</b><small>ใช้กล้องหน้าโทรศัพท์</small></button>}
      {!cameraOpen && <button className="employee-primary employee-submit" onClick={submitScan} disabled={!photo || busy}>{busy ? 'กำลังบันทึกเวลาและตำแหน่ง…' : 'บันทึกเวลา'}</button>}
      <p className="employee-privacy">เมื่อกดบันทึก ระบบส่งภาพใบหน้าและตำแหน่งของคุณให้บริษัทเพื่อบันทึกเวลา รายการจะรอผู้ดูแลตรวจสอบ</p>
    </section>}
    <canvas ref={canvasRef} hidden/>
    <footer className="employee-clock-footer">ไม่แน่ใจหรือมีปัญหา? แจ้งหัวหน้างานก่อนกลับ</footer>
  </main>;
}

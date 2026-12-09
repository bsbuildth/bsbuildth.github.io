import { collection, doc, getDoc, getDocs, limit, orderBy, query, serverTimestamp, setDoc, updateDoc, where } from 'firebase/firestore';
import { getDownloadURL, ref } from 'firebase/storage';
import { app, db, storage } from './config';

const functionUrl = import.meta.env.VITE_ATTENDANCE_FUNCTION_URL
  || `https://asia-southeast1-${app.options.projectId}.cloudfunctions.net/attendancePortal`;

export async function listAttendanceEmployees() {
  const snapshot = await getDocs(query(collection(db, 'attendanceEmployees'), orderBy('name')));
  return snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
}

export async function saveAttendanceEmployee({ id, name, photoDataUrl, active }) {
  const cleanName = String(name || '').trim().slice(0, 80);
  if (!cleanName) throw new Error('กรุณาใส่ชื่อพนักงาน');
  if (photoDataUrl && (!photoDataUrl.startsWith('data:image/jpeg;base64,') || photoDataUrl.length > 120_000)) {
    throw new Error('รูปประจำตัวไม่ถูกต้องหรือมีขนาดใหญ่เกินไป');
  }
  const employeeRef = id ? doc(db, 'attendanceEmployees', id) : doc(collection(db, 'attendanceEmployees'));
  await setDoc(employeeRef, {
    name: cleanName,
    ...(photoDataUrl ? { photoDataUrl } : {}),
    active: active !== false,
    updatedAt: serverTimestamp(),
    ...(id ? {} : { createdAt: serverTimestamp() }),
  }, { merge: true });
  return employeeRef.id;
}

export async function listAttendanceDays(day) {
  const snapshot = await getDocs(query(collection(db, 'attendanceDays'), where('day', '==', day)));
  return snapshot.docs.map(item => ({ id: item.id, ...item.data() })).sort((a, b) => String(a.employeeName || '').localeCompare(String(b.employeeName || ''), 'th'));
}

export async function listAttendanceScans(day) {
  const snapshot = await getDocs(query(collection(db, 'attendanceScans'), where('day', '==', day), limit(300)));
  return snapshot.docs.map(item => ({ id: item.id, ...item.data() })).sort((a, b) => (b.scannedAt?.toMillis?.() || 0) - (a.scannedAt?.toMillis?.() || 0));
}

export async function getAttendanceEvidenceUrl(path) {
  return path ? getDownloadURL(ref(storage, path)) : '';
}

export async function reviewAttendanceDay(id, status, reviewerEmail) {
  const allowed = ['present', 'late', 'half_day', 'absent', 'needs_more_info'];
  if (!allowed.includes(status)) throw new Error('สถานะตรวจสอบไม่ถูกต้อง');
  await updateDoc(doc(db, 'attendanceDays', id), {
    reviewStatus: status === 'needs_more_info' ? 'needs_more_info' : 'reviewed',
    reviewedStatus: status,
    reviewedBy: String(reviewerEmail || '').slice(0, 160),
    reviewedAt: serverTimestamp(),
  });
}

export async function createMissingAttendanceReview(employee) {
  if (!employee?.id || !employee?.name) throw new Error('ไม่พบข้อมูลพนักงาน');
  const id = `${todayBangkok()}_${employee.id}`;
  const ref = doc(db, 'attendanceDays', id);
  const existing = await getDoc(ref);
  if (existing.exists()) return id;
  await setDoc(ref, {
    day: todayBangkok(), employeeId: employee.id, employeeName: employee.name,
    suggestedStatus: 'absent', reviewStatus: 'pending', missingScan: true,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  });
  return id;
}

export async function getAttendancePortalSettings() {
  const snapshot = await getDoc(doc(db, 'attendanceSettings', 'portal'));
  return snapshot.exists() ? snapshot.data() : null;
}

export async function saveAttendancePortalKey(key) {
  if (key && (typeof key !== 'string' || key.length < 40 || key.length > 128)) throw new Error('ลิงก์พนักงานไม่ถูกต้อง');
  await setDoc(doc(db, 'attendanceSettings', 'portal'), {
    enabled: Boolean(key),
    accessKey: key || '',
    updatedAt: serverTimestamp(),
  });
}

export async function callAttendancePortal(payload) {
  const response = await fetch(functionUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || 'เชื่อมต่อระบบเช็คเวลาไม่สำเร็จ');
  return result;
}

export function todayBangkok() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = type => parts.find(part => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

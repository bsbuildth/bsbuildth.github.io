import {
  addDoc, collection, doc, getDoc, getDocs, limit, orderBy, query, serverTimestamp,
  setDoc, Timestamp, where, writeBatch,
} from 'firebase/firestore';
import { db } from './config';

const validStatuses = ['present', 'late', 'half_day', 'absent', 'needs_more_info'];

function requirePortalKey(key) {
  if (typeof key !== 'string' || key.length < 40 || key.length > 128) {
    throw new Error('ลิงก์เช็คเวลาไม่ถูกต้อง กรุณาขอลิงก์ใหม่จากผู้ดูแล');
  }
}

function timestampMillis(value) {
  return value?.toMillis?.() ?? (value ? new Date(value).getTime() : 0);
}

function minuteInBangkok(value) {
  const date = value?.toDate?.() || new Date(value);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  return Number(parts.find(part => part.type === 'hour')?.value || 0) * 60
    + Number(parts.find(part => part.type === 'minute')?.value || 0);
}

function eventTypeFor(value) {
  const minute = minuteInBangkok(value);
  if (minute >= 360 && minute <= 780) return 'check_in';
  if (minute > 780 && minute < 990) return 'late_arrival';
  if (minute >= 990 && minute <= 1320) return 'check_out';
  return 'outside_window';
}

function BangkokDayBounds(day) {
  const [year, month, date] = day.split('-').map(Number);
  const start = Date.UTC(year, month - 1, date) - 7 * 60 * 60 * 1000;
  return { start: Timestamp.fromMillis(start), end: Timestamp.fromMillis(start + 24 * 60 * 60 * 1000) };
}

export async function listAttendanceEmployees() {
  const snapshot = await getDocs(query(collection(db, 'attendanceEmployees'), orderBy('name')));
  return snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
}

export async function saveAttendanceEmployee({ id, name, active, dailyRate = 0, otRatePerHour = 0 }) {
  const cleanName = String(name || '').trim().slice(0, 80);
  if (!cleanName) throw new Error('กรุณาใส่ชื่อพนักงาน');
  const cleanDailyRate = Number(dailyRate);
  const cleanOtRate = Number(otRatePerHour);
  if (!Number.isFinite(cleanDailyRate) || cleanDailyRate < 0 || cleanDailyRate > 1000000
    || !Number.isFinite(cleanOtRate) || cleanOtRate < 0 || cleanOtRate > 1000000) {
    throw new Error('กรุณาตรวจสอบอัตราค่าแรงและ OT');
  }

  const portalSnapshot = await getDoc(doc(db, 'attendanceSettings', 'portal'));
  const portal = portalSnapshot.exists() ? portalSnapshot.data() : null;
  const employeeRef = id ? doc(db, 'attendanceEmployees', id) : doc(collection(db, 'attendanceEmployees'));
  const employeeData = {
    name: cleanName,
    active: active !== false,
    dailyRate: cleanDailyRate,
    otRatePerHour: cleanOtRate,
    updatedAt: serverTimestamp(),
    ...(id ? {} : { createdAt: serverTimestamp() }),
  };
  const batch = writeBatch(db);
  batch.set(employeeRef, employeeData, { merge: true });
  if (portal?.enabled && portal?.accessKey) {
    batch.set(doc(db, 'attendancePortals', portal.accessKey, 'employees', employeeRef.id), {
      employeeId: employeeRef.id, name: cleanName, active: active !== false,
    });
  }
  await batch.commit();
  return employeeRef.id;
}

export async function listAttendanceDays(day) {
  const snapshot = await getDocs(query(collection(db, 'attendanceDays'), where('day', '==', day)));
  return snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
}

export async function listAttendanceScans(day) {
  const bounds = BangkokDayBounds(day);
  const snapshot = await getDocs(query(
    collection(db, 'attendanceScans'),
    where('scannedAt', '>=', bounds.start), where('scannedAt', '<', bounds.end),
    orderBy('scannedAt', 'asc'), limit(500),
  ));
  return snapshot.docs.map(item => {
    const data = item.data();
    return { id: item.id, ...data, eventType: eventTypeFor(data.scannedAt) };
  });
}

export async function listAttendancePayrollRange(fromDay, toDay) {
  const start = BangkokDayBounds(fromDay).start;
  const endDate = new Date(`${toDay}T00:00:00.000Z`);
  endDate.setUTCDate(endDate.getUTCDate() + 1);
  const end = BangkokDayBounds(endDate.toISOString().slice(0, 10)).start;
  const [scanSnapshot, reviewSnapshot] = await Promise.all([
    getDocs(query(collection(db, 'attendanceScans'), where('scannedAt', '>=', start), where('scannedAt', '<', end), orderBy('scannedAt', 'asc'), limit(10000))),
    getDocs(query(collection(db, 'attendanceDays'), where('day', '>=', fromDay), where('day', '<=', toDay))),
  ]);
  return {
    scans: scanSnapshot.docs.map(item => ({ id: item.id, ...item.data(), eventType: eventTypeFor(item.data().scannedAt) })),
    reviews: reviewSnapshot.docs.map(item => ({ id: item.id, ...item.data() })),
  };
}

export async function approveAttendanceOvertime(item, hours, reviewerEmail) {
  const approvedHours = Number(hours);
  if (!Number.isFinite(approvedHours) || approvedHours < 0 || approvedHours > 24) throw new Error('กรุณากรอก OT ระหว่าง 0–24 ชั่วโมง');
  await setDoc(doc(db, 'attendanceDays', item.id), {
    day: item.day,
    employeeId: item.employeeId,
    employeeName: item.employeeName,
    overtimeApproved: true,
    overtimeHoursApproved: approvedHours,
    overtimeReviewedBy: String(reviewerEmail || '').slice(0, 160),
    overtimeReviewedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }, { merge: true });
}

export function summarizeAttendanceDays(employees, scans, reviews, day) {
  const scansByEmployee = new Map();
  scans.forEach(scan => {
    const list = scansByEmployee.get(scan.employeeId) || [];
    list.push(scan);
    scansByEmployee.set(scan.employeeId, list);
  });
  const reviewByEmployee = new Map(reviews.map(review => [review.employeeId, review]));

  return employees.map(employee => {
    const events = (scansByEmployee.get(employee.id) || [])
      .sort((a, b) => timestampMillis(a.scannedAt) - timestampMillis(b.scannedAt));
    const review = reviewByEmployee.get(employee.id) || {};
    const firstCheckIn = events.find(event => event.eventType === 'check_in');
    const lastCheckOut = events.filter(event => event.eventType === 'check_out').at(-1);
    const lateArrival = events.some(event => event.eventType === 'late_arrival');
    let suggestedStatus = 'pending';
    if (firstCheckIn) {
      const minute = minuteInBangkok(firstCheckIn.scannedAt);
      suggestedStatus = minute < 480 ? 'present' : minute <= 510 ? 'late' : 'half_day';
    } else if (lateArrival) suggestedStatus = 'absent';
    else if (lastCheckOut || events.length) suggestedStatus = 'needs_more_info';

    return {
      ...review,
      id: review.id || `${day}_${employee.id}`,
      day,
      employeeId: employee.id,
      employeeName: employee.name,
      firstCheckInAt: firstCheckIn?.scannedAt || null,
      firstCheckInScanId: firstCheckIn?.id || '',
      lastCheckOutAt: lastCheckOut?.scannedAt || null,
      lastCheckOutScanId: lastCheckOut?.id || '',
      suggestedStatus: review.suggestedStatus || suggestedStatus,
      scans: events,
    };
  });
}

export function summarizeAttendancePayroll(employees, scans, reviews, fromDay, toDay) {
  const totals = new Map(employees.map(employee => [employee.id, {
    employeeId: employee.id, employeeName: employee.name,
    dailyRate: Number(employee.dailyRate) || 0,
    otRatePerHour: Number(employee.otRatePerHour) || 0,
    fullDays: 0, halfDays: 0, absentDays: 0, pendingDays: 0,
    overtimeMinutes: 0, regularPay: 0, overtimePay: 0, totalPay: 0,
  }]));
  const scansByDay = new Map();
  scans.forEach(scan => {
    const scannedDay = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(scan.scannedAt?.toDate?.() || new Date(scan.scannedAt));
    const list = scansByDay.get(scannedDay) || [];
    list.push(scan);
    scansByDay.set(scannedDay, list);
  });
  const [year, month, date] = fromDay.split('-').map(Number);
  const cursor = new Date(Date.UTC(year, month - 1, date));
  const [endYear, endMonth, endDate] = toDay.split('-').map(Number);
  const end = Date.UTC(endYear, endMonth - 1, endDate);
  while (cursor.getTime() <= end) {
    const day = cursor.toISOString().slice(0, 10);
    const dayScans = scansByDay.get(day) || [];
    const dayReviews = reviews.filter(review => review.day === day);
    const summaries = summarizeAttendanceDays(employees, dayScans, dayReviews, day);
    summaries.forEach(summary => {
      const total = totals.get(summary.employeeId);
      if (!total) return;
      const isFinal = summary.reviewStatus === 'reviewed' && ['present', 'late', 'half_day', 'absent'].includes(summary.reviewedStatus);
      if (!summary.scans.length && !summary.reviewStatus && !summary.missingScan) return;
      if (!isFinal) { total.pendingDays += 1; return; }
      if (summary.reviewedStatus === 'present' || summary.reviewedStatus === 'late') {
        total.fullDays += 1;
        total.regularPay += total.dailyRate;
      } else if (summary.reviewedStatus === 'half_day') {
        total.halfDays += 1;
        total.regularPay += total.dailyRate / 2;
      } else if (summary.reviewedStatus === 'absent') total.absentDays += 1;

      if (summary.overtimeApproved) total.overtimeMinutes += (Number(summary.overtimeHoursApproved) || 0) * 60;
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return [...totals.values()].map(total => {
    total.overtimePay = Math.round((total.overtimeMinutes / 60 * total.otRatePerHour) * 100) / 100;
    total.regularPay = Math.round(total.regularPay * 100) / 100;
    total.totalPay = Math.round((total.regularPay + total.overtimePay) * 100) / 100;
    total.overtimeHours = Math.round(total.overtimeMinutes / 60 * 100) / 100;
    return total;
  });
}

export async function reviewAttendanceDay(item, status, reviewerEmail) {
  if (!validStatuses.includes(status)) throw new Error('สถานะตรวจสอบไม่ถูกต้อง');
  await setDoc(doc(db, 'attendanceDays', item.id), {
    day: item.day,
    employeeId: item.employeeId,
    employeeName: item.employeeName,
    suggestedStatus: item.suggestedStatus || 'pending',
    reviewStatus: status === 'needs_more_info' ? 'needs_more_info' : 'reviewed',
    reviewedStatus: status,
    reviewedBy: String(reviewerEmail || '').slice(0, 160),
    reviewedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }, { merge: true });
}

export async function createMissingAttendanceReview(employee, day) {
  if (!employee?.id || !employee?.name) throw new Error('ไม่พบข้อมูลพนักงาน');
  const id = `${day}_${employee.id}`;
  const reviewRef = doc(db, 'attendanceDays', id);
  const existing = await getDoc(reviewRef);
  if (existing.exists()) return id;
  await setDoc(reviewRef, {
    day, employeeId: employee.id, employeeName: employee.name,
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
  if (!key) {
    await setDoc(doc(db, 'attendanceSettings', 'portal'), {
      enabled: false, accessKey: '', updatedAt: serverTimestamp(),
    });
    return;
  }

  const employees = await getDocs(collection(db, 'attendanceEmployees'));
  const activeEmployees = employees.docs.map(item => ({ id: item.id, ...item.data() }));
  for (let offset = 0; offset < activeEmployees.length; offset += 450) {
    const batch = writeBatch(db);
    activeEmployees.slice(offset, offset + 450).forEach(employee => {
      batch.set(doc(db, 'attendancePortals', key, 'employees', employee.id), {
        employeeId: employee.id, name: employee.name, active: employee.active !== false,
      });
    });
    await batch.commit();
  }
  await setDoc(doc(db, 'attendanceSettings', 'portal'), {
    enabled: true, accessKey: key, updatedAt: serverTimestamp(),
  });
}

export async function callAttendancePortal({ action, accessKey, employeeId, location }) {
  requirePortalKey(accessKey);
  if (action === 'directory') {
    const snapshot = await getDocs(query(
      collection(db, 'attendancePortals', accessKey, 'employees'), where('active', '==', true),
    ));
    const employees = snapshot.docs.map(item => ({ id: item.id, ...item.data() }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'th'));
    return { employees };
  }
  if (action !== 'scan') throw new Error('ไม่รู้จักรายการที่ส่งมา');
  if (typeof employeeId !== 'string' || !employeeId) throw new Error('กรุณาเลือกชื่อพนักงาน');
  if (!location || !Number.isFinite(location.latitude) || location.latitude < -90 || location.latitude > 90
    || !Number.isFinite(location.longitude) || location.longitude < -180 || location.longitude > 180
    || !Number.isFinite(location.accuracy) || location.accuracy < 0 || location.accuracy > 10000) {
    throw new Error('อ่านตำแหน่งไม่สำเร็จ กรุณาเปิดตำแหน่งมือถือแล้วลองอีกครั้ง');
  }

  const employeeSnapshot = await getDoc(doc(db, 'attendancePortals', accessKey, 'employees', employeeId));
  if (!employeeSnapshot.exists() || employeeSnapshot.data().active !== true) {
    throw new Error('ไม่พบรายชื่อพนักงานหรือปิดใช้งานแล้ว');
  }
  const employee = employeeSnapshot.data();
  const scanRef = await addDoc(collection(db, 'attendanceScans'), {
    employeeId, employeeName: employee.name, accessKey,
    location: { latitude: location.latitude, longitude: location.longitude, accuracy: location.accuracy },
    scannedAt: serverTimestamp(),
  });
  const savedScan = await getDoc(scanRef);
  const scannedAt = savedScan.data()?.scannedAt;
  const minute = minuteInBangkok(scannedAt);
  return {
    time: scannedAt?.toDate?.().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' }) || '',
    eventType: eventTypeFor(scannedAt),
    message: minute >= 360 && minute <= 780 ? 'บันทึกเวลาเข้างานและตำแหน่งแล้ว'
      : minute >= 990 && minute <= 1320 ? 'บันทึกเวลาออกงานและตำแหน่งแล้ว'
        : 'บันทึกเวลาและตำแหน่งแล้ว กรุณาแจ้งหัวหน้างานให้ตรวจสอบ',
  };
}

export function todayBangkok() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = type => parts.find(part => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}


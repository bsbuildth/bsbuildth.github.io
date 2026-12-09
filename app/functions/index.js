const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { google } = require('googleapis');

if (!getApps().length) initializeApp();
setGlobalOptions({ region: 'asia-southeast1', maxInstances: 3 });

const db = getFirestore();
const bucket = getStorage().bucket();
const driveServiceAccount = 'firebase-adminsdk-fbsvc@bs-build.iam.gserviceaccount.com';
const allowedOrigins = new Set(['https://bsbuildth.github.io', 'http://localhost:5173', 'http://127.0.0.1:5173']);

function sendCors(req, res) {
  const origin = req.get('origin');
  if (origin && allowedOrigins.has(origin)) res.set('Access-Control-Allow-Origin', origin);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
}

function safeName(value, fallback) {
  const text = String(value || fallback).replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
  return (text || fallback).slice(0, 90);
}

function dateFolder(value) {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? value : new Date().toISOString().slice(0, 10);
  return `อัปเดต-${iso}`;
}

async function requireAdmin(req) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!match) throw Object.assign(new Error('กรุณาเข้าสู่ระบบผู้ดูแลอีกครั้ง'), { status: 401 });
  const token = await getAuth().verifyIdToken(match[1]);
  if (token.admin !== true) throw Object.assign(new Error('บัญชีนี้ไม่มีสิทธิ์อัปเดตรูปหน้างาน'), { status: 403 });
  return token;
}

function getDrive() {
  const rootFolderId = process.env.DRIVE_ROOT_FOLDER_ID;
  if (!rootFolderId) throw new Error('ยังไม่ได้ตั้งค่าโฟลเดอร์หลักของ Google Drive');
  const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/drive'] });
  return { drive: google.drive({ version: 'v3', auth }), rootFolderId };
}

async function findOrCreateFolder(drive, parentId, name) {
  const escaped = name.replace(/'/g, "\\'");
  const existing = await drive.files.list({
    q: `mimeType = 'application/vnd.google-apps.folder' and '${parentId}' in parents and name = '${escaped}' and trashed = false`,
    fields: 'files(id,webViewLink)', pageSize: 1, spaces: 'drive',
  });
  if (existing.data.files?.[0]) return existing.data.files[0];
  const created = await drive.files.create({
    requestBody: { name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
    fields: 'id,webViewLink',
  });
  return created.data;
}

async function makeTargetFolder(data) {
  const { drive, rootFolderId } = getDrive();
  const project = await findOrCreateFolder(drive, rootFolderId, safeName(data.projectName, 'โครงการไม่มีชื่อ'));
  const month = await findOrCreateFolder(drive, project.id, String(data.updateDate || '').slice(0, 7) || 'ไม่ระบุเดือน');
  const update = await findOrCreateFolder(drive, month.id, dateFolder(data.updateDate));
  return { drive, folder: update };
}

async function uploadToDrive(drive, parentId, updateId, photo) {
  const source = bucket.file(photo.sourcePath);
  const [exists] = await source.exists();
  if (!exists) throw new Error(`ไม่พบไฟล์ต้นฉบับ ${photo.name}`);
  const found = await drive.files.list({
    q: `'${parentId}' in parents and trashed = false and appProperties has { key='bsBuildPhotoId' and value='${photo.id}' }`,
    fields: 'files(id,webViewLink)', pageSize: 1, spaces: 'drive',
  });
  if (found.data.files?.[0]) return found.data.files[0];
  const [contents] = await source.download();
  const response = await drive.files.create({
    requestBody: { name: safeName(photo.name, `${photo.id}.jpg`), parents: [parentId], appProperties: { bsBuildPhotoId: photo.id, bsBuildUpdateId: String(updateId) } },
    media: { mimeType: 'application/octet-stream', body: Readable.from(contents) },
    fields: 'id,webViewLink',
  });
  return response.data;
}

exports.syncSiteUpdateToDrive = onRequest({ timeoutSeconds: 540, memory: '512MiB', serviceAccount: driveServiceAccount }, async (req, res) => {
  sendCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).json({ message: 'ใช้ได้เฉพาะ POST' });
  try {
    await requireAdmin(req);
    const { updateId, operationId } = req.body || {};
    if (!updateId || !operationId) return res.status(400).json({ message: 'ข้อมูลการส่งรูปไม่ครบ' });
    const ref = db.collection('siteUpdates').doc(String(updateId));
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ message: 'ไม่พบรายการอัปเดต' });
    const data = snapshot.data();
    if (data.operationId !== operationId) return res.status(409).json({ message: 'รหัสการส่งรูปไม่ตรงกัน' });
    if (data.status === 'saved' && data.driveUrl) return res.json({ folderId: data.driveFolderId, driveUrl: data.driveUrl, reused: true });
    const { drive, folder } = await makeTargetFolder(data);
    let photos = Array.isArray(data.photos) ? data.photos : [];
    const replacePhoto = replacement => { photos = photos.map(photo => photo.id === replacement.id ? replacement : photo); };
    for (const photo of photos) {
      if (!photo.sourcePath && photo.driveFileId) continue;
      if (photo.driveFileId && photo.sourcePath) {
        await bucket.file(photo.sourcePath).delete({ ignoreNotFound: true });
        const completed = { ...photo, sourcePath: '', syncStatus: 'done' };
        replacePhoto(completed);
        await ref.update({ photos, updatedAt: FieldValue.serverTimestamp() });
        continue;
      }
      if (!photo.sourcePath) continue;
      const file = await uploadToDrive(drive, folder.id, updateId, photo);
      const uploaded = { ...photo, driveFileId: file.id || '', driveUrl: file.webViewLink || '', syncStatus: 'uploaded' };
      replacePhoto(uploaded);
      await ref.update({ status: 'uploading', photos, driveFolderId: folder.id, driveUrl: folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`, updatedAt: FieldValue.serverTimestamp() });
      await bucket.file(photo.sourcePath).delete({ ignoreNotFound: true });
      const completed = { ...uploaded, sourcePath: '', syncStatus: 'done' };
      replacePhoto(completed);
      await ref.update({ photos, updatedAt: FieldValue.serverTimestamp() });
    }
    const driveUrl = folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`;
    await ref.update({ status: 'saved', photos, driveFolderId: folder.id, driveUrl, lastError: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
    return res.json({ folderId: folder.id, driveUrl });
  } catch (error) {
    console.error('syncSiteUpdateToDrive failed', error);
    return res.status(error.status || 500).json({ message: error.message || 'ส่งรูปเข้า Google Drive ไม่สำเร็จ' });
  }
});

exports.removeExpiredSiteUpdatePreviews = onSchedule({ schedule: '30 2 * * *', timeZone: 'Asia/Bangkok', timeoutSeconds: 540, serviceAccount: driveServiceAccount }, async () => {
  const expired = await db.collection('siteUpdates').where('previewExpiresAt', '<=', Timestamp.now()).limit(250).get();
  await Promise.all(expired.docs.map(async snapshot => {
    const data = snapshot.data();
    await Promise.all((data.photos || []).map(photo => photo.thumbnailPath ? bucket.file(photo.thumbnailPath).delete({ ignoreNotFound: true }) : Promise.resolve()));
    await snapshot.ref.update({
      photos: (data.photos || []).map(photo => ({ ...photo, thumbnailUrl: '', previewStatus: 'expired' })),
      previewExpiresAt: FieldValue.delete(), previewsExpiredAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    });
  }));
});

// Employee clocking endpoint. Face photographs and precise location remain in
// private Firebase services; the public employee page receives only the small
// selection portraits needed to identify the correct name.
function bangkokParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

function validCoordinate(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

async function validateAttendancePortalKey(key) {
  if (typeof key !== 'string' || key.length < 40 || key.length > 128) {
    throw Object.assign(new Error('ลิงก์เช็คเวลาไม่ถูกต้อง กรุณาขอลิงก์ใหม่จากผู้ดูแล'), { status: 401 });
  }
  const portal = await db.collection('attendanceSettings').doc('portal').get();
  if (!portal.exists || portal.data().enabled !== true || portal.data().accessKey !== key) {
    throw Object.assign(new Error('ลิงก์เช็คเวลาหมดอายุหรือถูกปิดแล้ว'), { status: 401 });
  }
}

exports.attendancePortal = onRequest({ timeoutSeconds: 30, memory: '512MiB' }, async (req, res) => {
  sendCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).json({ message: 'ใช้ได้เฉพาะ POST' });
  try {
    const body = req.body || {};
    await validateAttendancePortalKey(body.accessKey);

    if (body.action === 'directory') {
      const snapshot = await db.collection('attendanceEmployees').where('active', '==', true).limit(120).get();
      const employees = snapshot.docs.map(item => {
        const data = item.data();
        const photo = String(data.photoDataUrl || '');
        return { id: item.id, name: String(data.name || '').slice(0, 80), photoDataUrl: /^data:image\/jpeg;base64,/.test(photo) && photo.length <= 120_000 ? photo : '' };
      }).filter(item => item.name);
      employees.sort((a, b) => a.name.localeCompare(b.name, 'th'));
      return res.json({ employees });
    }

    if (body.action !== 'scan') return res.status(400).json({ message: 'ไม่รู้จักรายการที่ส่งมา' });
    const employeeId = String(body.employeeId || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(employeeId)) return res.status(400).json({ message: 'กรุณาเลือกชื่อพนักงาน' });
    const profile = await db.collection('attendanceEmployees').doc(employeeId).get();
    if (!profile.exists || profile.data().active !== true) return res.status(404).json({ message: 'ไม่พบรายชื่อพนักงานหรือถูกปิดใช้งานแล้ว' });

    const photoDataUrl = String(body.photoDataUrl || '');
    const imageMatch = photoDataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
    if (!imageMatch || photoDataUrl.length > 700_000) return res.status(400).json({ message: 'รูปสแกนไม่ถูกต้อง กรุณาถ่ายใหม่' });
    const location = body.location || {};
    if (!validCoordinate(location.latitude, -90, 90) || !validCoordinate(location.longitude, -180, 180)) {
      return res.status(400).json({ message: 'ยังอ่านตำแหน่งมือถือไม่ได้ กรุณาเปิดตำแหน่งแล้วลองอีกครั้ง' });
    }
    const accuracy = Number(location.accuracy);
    if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 10000) return res.status(400).json({ message: 'ตำแหน่งยังไม่แม่นยำ กรุณาลองอีกครั้ง' });

    const now = new Date();
    const local = bangkokParts(now);
    const day = `${local.year}-${local.month}-${local.day}`;
    const minuteOfDay = Number(local.hour) * 60 + Number(local.minute);
    let eventType = 'outside_window';
    let suggestion = 'needs_more_info';
    if (minuteOfDay >= 360 && minuteOfDay <= 780) {
      eventType = 'check_in';
      suggestion = minuteOfDay < 480 ? 'present' : minuteOfDay <= 510 ? 'late' : 'half_day';
    } else if (minuteOfDay > 780 && minuteOfDay < 990) {
      eventType = 'late_arrival';
      suggestion = 'absent';
    } else if (minuteOfDay >= 990 && minuteOfDay <= 1320) {
      eventType = 'check_out';
      suggestion = 'needs_more_info';
    } else if (minuteOfDay > 1320) {
      eventType = 'outside_window';
      suggestion = 'needs_more_info';
    }

    const employee = profile.data();
    const scanRef = db.collection('attendanceScans').doc();
    const dayRef = db.collection('attendanceDays').doc(`${day}_${employeeId}`);
    const evidencePath = `attendance-evidence/${day}/${employeeId}/${scanRef.id}.jpg`;
    const imageBytes = Buffer.from(imageMatch[1], 'base64');
    if (!imageBytes.length || imageBytes.length > 500_000) return res.status(400).json({ message: 'รูปใหญ่เกินไป กรุณาถ่ายใหม่' });
    await bucket.file(evidencePath).save(imageBytes, {
      resumable: false,
      public: false,
      metadata: {
        contentType: 'image/jpeg', cacheControl: 'private, no-store',
        metadata: { firebaseStorageDownloadTokens: randomUUID() },
      },
    });

    const scannedAt = Timestamp.fromDate(now);
    let result = { eventType, suggestion, firstCheckIn: false, latestCheckOut: false };
    await db.runTransaction(async transaction => {
      const previous = await transaction.get(dayRef);
      const current = previous.exists ? previous.data() : {};
      const dayData = {
        day, employeeId, employeeName: String(employee.name || '').slice(0, 80),
        reviewStatus: current.reviewStatus || 'pending',
        reviewedStatus: current.reviewedStatus || '',
        updatedAt: Timestamp.now(),
      };

      if (eventType === 'check_in') {
        if (!current.firstCheckInAt) {
          dayData.firstCheckInAt = scannedAt;
          dayData.firstCheckInScanId = scanRef.id;
          dayData.suggestedStatus = suggestion;
          result.firstCheckIn = true;
        } else {
          dayData.firstCheckInAt = current.firstCheckInAt;
          dayData.firstCheckInScanId = current.firstCheckInScanId || '';
          dayData.suggestedStatus = current.suggestedStatus || suggestion;
        }
      } else if (eventType === 'late_arrival') {
        dayData.suggestedStatus = current.firstCheckInAt ? (current.suggestedStatus || 'present') : 'absent';
        dayData.lateArrivalScanId = scanRef.id;
      } else if (eventType === 'check_out') {
        dayData.lastCheckOutAt = scannedAt;
        dayData.lastCheckOutScanId = scanRef.id;
        dayData.suggestedStatus = current.firstCheckInAt ? (current.suggestedStatus || 'present') : 'needs_more_info';
        result.latestCheckOut = true;
      } else {
        dayData.suggestedStatus = current.suggestedStatus || 'needs_more_info';
      }

      transaction.set(dayRef, dayData, { merge: true });
      transaction.set(scanRef, {
        day, employeeId, employeeName: String(employee.name || '').slice(0, 80),
        eventType, suggestedStatus: suggestion, scannedAt,
        location: { latitude: location.latitude, longitude: location.longitude, accuracy },
        evidencePath, identityReview: 'pending', createdAt: Timestamp.now(),
      });
    });

    return res.json({
      day, time: `${local.hour}:${local.minute}`, eventType, suggestion,
      firstCheckIn: result.firstCheckIn, latestCheckOut: result.latestCheckOut,
      message: 'บันทึกภาพสแกน เวลา และตำแหน่งแล้ว รายการรอผู้ดูแลตรวจสอบ',
    });
  } catch (error) {
    console.error('attendancePortal failed', error);
    return res.status(error.status || 500).json({ message: error.message || 'บันทึกเวลาไม่สำเร็จ กรุณาติดต่อผู้ดูแล' });
  }
});

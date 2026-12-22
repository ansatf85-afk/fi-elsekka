// سيرفر "في السكة" - من غير أي مكتبات. التشغيل: node server.js
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');

// السيرفر مايقعش بسبب أي خطأ مفاجئ: نسجّله ونكمّل شغل
process.on('uncaughtException', e => console.error('uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e && e.stack || e));

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;           // مكان حفظ البيانات
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';      // اختياري: يقفل صفحة الحسابات
const FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 12 * 1024 * 1024, MAX_IMG = 2 * 1024 * 1024;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, 'certs');   // key.pem + cert.pem
const BOUNDS = { south: 21.9, north: 31.8, west: 24.6, east: 36.95 };   // حدود مصر كلها
const GOVS = JSON.parse(fs.readFileSync(path.join(__dirname, 'govs.json'), 'utf8'));   // الـ27 محافظة: الاسم + المركز + الحدود [جنوب، شمال، غرب، شرق]
const govOf = n => GOVS.find(g => g.n === (n === 'بورفؤاد' ? 'بورسعيد' : n));
const inBox = (lat, lng, b) => lat >= b.south - .05 && lat <= b.north + .05 && lng >= b.west - .05 && lng <= b.east + .05;

// أول تشغيل على استضافة: لو فيه data.json جنب السيرفر وما فيش واحد في مكان الحفظ، ننسخه
try {
  const seed = path.join(__dirname, 'data.json');
  if (DATA_DIR !== __dirname && !fs.existsSync(FILE) && fs.existsSync(seed)) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.copyFileSync(seed, FILE); }
} catch (e) { console.error('نسخ البيانات فشل:', e.message); }
let db = { v: 1, orders: [], drivers: [], feedback: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { /* أول تشغيل */ }
db.feedback = db.feedback || [];
db.reports = db.reports || [];
const pos = {};
const hits = {}, fails = {};                                               // مواقع المناديب اللحظية
let timer;

let flushing = false, again = false;
function flush() {   // كتابة غير متزامنة: السيرفر يفضل شغال وقت الحفظ
  if (flushing) { again = true; return; }
  flushing = true;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { }
  fs.writeFile(FILE + '.tmp', JSON.stringify(db), e => {
    if (e) { console.error('فشل الحفظ:', e.message); flushing = false; return; }
    fs.rename(FILE + '.tmp', FILE, e2 => { if (e2) console.error('فشل الحفظ:', e2.message); flushing = false; if (again) { again = false; flush(); } });
  });
}
function flushSync() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('فشل الحفظ:', e.message); } }
function touch() { db.v++; clearTimeout(timer); timer = setTimeout(flush, 1500); }
['SIGINT', 'SIGTERM'].forEach(s => process.on(s, () => { flushSync(); process.exit(0); }));
// الصور (بطاقات، سيلفي، تحويلات) في ملفات لوحدها مش جوه data.json، عشان الداتا تفضل صغيرة وسريعة
const IMG_DIR = path.join(DATA_DIR, 'img');
const imgFile = k => path.join(IMG_DIR, String(k).replace(/[^\w.-]/g, '') + '.txt');
const putImg = (key, data) => { try { fs.mkdirSync(IMG_DIR, { recursive: true }); } catch (e) { } fs.writeFile(imgFile(key), data, e => e && console.error('صورة:', e.message)); return 'file:' + key; };
const getImg = v => { if (typeof v !== 'string' || !v.startsWith('file:')) return v; try { return fs.readFileSync(imgFile(v.slice(5)), 'utf8'); } catch (e) { return null; } };
const delImg = v => { if (typeof v === 'string' && v.startsWith('file:')) fs.unlink(imgFile(v.slice(5)), () => { }); };
const dropO = o => { delImg(o.payProof); delImg(o.proofPhoto); };

const fail = (status, msg) => { const e = new Error(msg); e.status = status; throw e; };
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isPhone = p => /^01[0125]\d{8}$/.test(p);
// تحقق حقيقي: لازم تكون صورة فعلًا (JPEG/PNG/WebP) مش مجرد نص بيبدأ بـ data:image
const isImg = s => {
  if (typeof s !== 'string' || s.length > MAX_IMG) return false;
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (!m) return false;
  const h = Buffer.from(m[2].slice(0, 24), 'base64');
  return (h[0] === 0xFF && h[1] === 0xD8) ||                                   // JPEG
    (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4E && h[3] === 0x47) ||  // PNG
    (h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WEBP'); // WebP
};
const isNum = n => typeof n === 'number' && Number.isFinite(n);
const newId = p => p + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const ratingOf = d => (d && d.rc ? Math.round(d.rs / d.rc * 10) / 10 : 0);
const pub = d => ({ id: d.id, name: d.name, phone: d.phone, verified: true, rating: ratingOf(d), ratings: (d && d.rc) || 0 });
// رقم إنستا باي بتاع المندوب: رقم موبايل أو عنوان (اسم@instapay)
const cleanIP = v => { const s = String(v == null ? '' : v).trim().slice(0, 60); return isPhone(s) || /^[a-z0-9._-]{3,30}@[a-z]{3,15}$/i.test(s) ? s.toLowerCase() : ''; };
const findOrder = id => db.orders.find(o => o.id === id) || fail(404, 'الأوردر مش موجود');
const findDriver = id => db.drivers.find(d => d.id === id) || fail(403, 'حساب المندوب مش موجود');
function authDriver(b) {
  const d = findDriver(b.driverId);
  if (govOf(b.gov)) d.gov = govOf(b.gov).n;   // محافظة المندوب (عشان الإشعارات والأوردرات تيجي من محافظته بس)
  if (!b.token || !(d.tokens || []).includes(b.token)) fail(401, 'سجّل دخولك تاني');
  return d;
}
const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 32).toString('hex');
function newToken(d) { const t = crypto.randomBytes(16).toString('hex'); d.tokens = [...(d.tokens || []).slice(-4), t]; return t; }
// حد أقصى للطلبات: مفتاح + عدد + مدة
function limit(key, max, ms) {
  const now = Date.now(), h = (hits[key] || []).filter(t => now - t < ms);
  if (h.length >= max) fail(429, 'محاولات كتير، استنى شوية وجرّب تاني');
  h.push(now); hits[key] = h;
}
// عميل موثوق: عدّى TRUST_AFTER أوردر اتأكدوا بإيدك واتسلّموا، ومترفضلوش تحويل قبل كده
// عمولة التطبيق: 15% من سعر التوصيل (البونص كله للمندوب)
const COMMISSION = Number(process.env.COMMISSION) || 0.15;
const r2 = n => Math.round(n * 100) / 100;
const cutOf = o => (o.commission != null ? o.commission : r2(o.deliveryFee * COMMISSION));
const netOf = o => r2(o.deliveryFee - cutOf(o) + (o.bonus || 0));
const TRUST_AFTER = Number(process.env.TRUST_AFTER) || 10;
const isTrusted = phone => {
  const mine = db.orders.filter(x => x.recipientPhone === phone);
  if (mine.some(x => x.wasRejected)) return false;
  return mine.filter(x => x.status === 'delivered' && x.clientPaid && !x.autoApproved).length >= TRUST_AFTER;
};
const clientIp = req => {   // IP العميل الحقيقي: x-real-ip لو موجود، وإلا آخر قيمة في x-forwarded-for (اللي بيضيفها البروكسي، مش اللي يكتبها العميل)
  const xr = String(req.headers['x-real-ip'] || '').trim(); if (xr) return xr;
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  return xf.length ? xf[xf.length - 1] : String(req.socket.remoteAddress || '');
};
const admTok = id => crypto.createHmac('sha256', vapid.priv).update('img:' + id).digest('hex').slice(0, 24);   // لينك صورة التحويل للأدمن من غير ما كلمة السر تظهر في اللينك
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
const needAdmin = req => {
  if (!ADMIN_PASSWORD) fail(503, 'لازم تضيف ADMIN_PASSWORD في إعدادات الاستضافة');   // مفيش لوحة أدمن مفتوحة من غير كلمة سر
  const ip = clientIp(req), f = fails['adm' + ip] || { n: 0, until: 0 };
  if (f.until > Date.now()) fail(429, 'محاولات غلط كتير، جرّب بعد شوية');
  if (!crypto.timingSafeEqual(sha(req.headers['x-admin'] || ''), sha(ADMIN_PASSWORD))) {
    f.n++; if (f.n >= 8) { f.until = Date.now() + 15 * 60000; f.n = 0; } fails['adm' + ip] = f;
    fail(401, 'كلمة السر غلط');
  }
  delete fails['adm' + ip];
};

// كل واحد بياخد اللي يخصه بس: العميل أوردراته + بيانات المندوب أثناء التوصيل فقط
const VEHICLES = ['موتوسيكل', 'توكتوك', 'اسكيت', 'عجلة', 'عربية', 'ماشي', 'مواصلات'];
const online = {};
const setOnline = (id, lat, lng, veh) => { const old = online[id] || {}; online[id] = { lat, lng, t: Date.now(), vehicle: VEHICLES.includes(veh) ? veh : (old.vehicle || '') }; };   // مواقع المناديب الشغالين دلوقتي
const watching = {}; // آخر مرة عميل كان فاتح تتبع أوردر (orderId -> وقت)
const distKm = (a, b) => { const r = Math.PI / 180, dl = (b.lat - a.lat) * r, dg = (b.lng - a.lng) * r, x = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dg / 2) ** 2; return 6371 * 2 * Math.asin(Math.sqrt(x)); };
const isLive = p => p && Date.now() - p.t < 120000;
// نقطة الاستلام (مكان المرسل): من هنا بنحسب القرب، لأن المندوب بيروح للمرسل الأول
const srcPt = o => (isNum(o.pickupLat) && isNum(o.pickupLng) ? { lat: o.pickupLat, lng: o.pickupLng } : o);
const nearbyList = o => { const ex = new Set((o.offers || []).map(x => x.driverId)); return Object.entries(online).filter(([id, p]) => isLive(p) && !ex.has(id) && distKm(p, srcPt(o)) <= 5).map(([, p]) => ({ lat: p.lat, lng: p.lng, vehicle: p.vehicle || '' })); };
const nearbyCount = o => Object.values(online).filter(p => isLive(p) && distKm(p, srcPt(o)) <= 5).length;
// العميل بيشوف عروض المناديب بأسمائهم وأسعارهم وبعدهم
const withOffers = o => ({ ...o, offers: (o.offers || []).map(x => { const d = db.drivers.find(y => y.id === x.driverId), p = online[x.driverId]; return { driverId: x.driverId, name: d ? d.name : '', rating: ratingOf(d), ratings: (d && d.rc) || 0, price: x.price, vehicle: x.vehicle || '', km: isLive(p) ? distKm(p, srcPt(o)) : null, lat: isLive(p) ? p.lat : null, lng: isLive(p) ? p.lng : null }; }) });
// المندوب مايشوفش العنوان بالظبط ولا عروض غيره غير بعد "تم استلام الأوردر"
const forDriver = (o, did) => {
  const base = { ...o, offers: (o.offers || []).filter(x => did && x.driverId === did) };
  if (!(did && o.driverId === did)) delete base.recvToken;   // لينك موقع المستلم بيظهر للمندوب المختار بس
  // مكان المرسل بالظبط بيظهر للمندوب اللي العميل اختاره بعد التأكيد بس، وغيره يشوف مكان تقريبي
  const mine = !!did && o.driverId === did && (o.status === 'accepted' || o.status === 'handed' || o.status === 'delivered');
  if (!mine && isNum(o.pickupLat) && isNum(o.pickupLng)) { base.pickupLat = Math.round(o.pickupLat * 100) / 100; base.pickupLng = Math.round(o.pickupLng * 100) / 100; }
  return o.picked ? base : { ...base, recipientName: '', recipientPhone: '', lat: Math.round(o.lat * 100) / 100, lng: Math.round(o.lng * 100) / 100, address: o.area + ' (العنوان بيظهر بعد ما تستلم الأوردر)' };
};

// المستلم بيشوف بس اللي يخصه: مفيش رقم المرسل ولا الفلوس ولا العروض
const forRecipient = o => ({
  id: o.id, wantVehicle: o.wantVehicle || '', createdAt: o.createdAt, title: o.title, status: o.status, area: o.area, address: o.address, lat: o.lat, lng: o.lng,
  locPending: !!o.locPending, recipientName: o.recipientName, recipientPhone: o.recipientPhone, senderName: o.clientName,
  driverId: (o.status === 'pending' || o.status === 'accepted' || o.status === 'handed') ? o.driverId : null, vehicle: o.status === 'delivered' ? '' : (o.vehicle || ''), reported: db.reports.some(r => r.orderId === o.id), picked: !!o.picked, rv: true, drvOk: o.drvOk === undefined ? null : o.drvOk, rating: o.rating || 0,
  deliveryFee: o.deliveryFee, bonus: o.bonus || 0, payCode: o.payCode || '', clientPaid: !!o.clientPaid, payUploaded: !!o.payProof, rejected: !!o.rejected, handedAt: o.handedAt || null
});

let IDX = { v: -1 };
// فهارس بتتبني مرة لكل تغيير في الداتا، عشان كل طلب يشتغل على أوردرات صاحبه بس (مش كل أوردرات مصر)
function idx() {
  if (IDX.v === db.v) return IDX;
  const c = Object.create(null), r = Object.create(null), d = Object.create(null), n = Object.create(null);
  for (const o of db.orders) {
    (c[o.clientPhone] = c[o.clientPhone] || []).push(o);
    (r[o.recipientPhone] = r[o.recipientPhone] || []).push(o);
    if (o.driverId) (d[o.driverId] = d[o.driverId] || []).push(o);
    if (o.status === 'new') { const k = (govOf(o.area) || {}).n || o.area; (n[k] = n[k] || []).push(o); }
  }
  return IDX = { v: db.v, c, r, d, n, dm: new Map(db.drivers.map(x => [x.id, x])) };
}
const liveSt = o => o.status === 'pending' || o.status === 'accepted' || o.status === 'handed';
const goneDrv = o => (o.status === 'delivered' ? { ...o, driverId: null, vehicle: '' } : o);   // بعد التسليم بيانات المندوب بتتشال من عند المرسل والمستلم

function state(q) {
  const phone = q.get('phone') || '', rphone = q.get('rphone') || '', since = Number(q.get('since')), gv = govOf(q.get('gov'));
  const I = idx(), dr = I.dm.get(q.get('driver'));
  const did = dr && (dr.tokens || []).includes(q.get('token')) ? dr.id : '';
  // العميل فاتح تتبع أوردره دلوقتي: نسجّل ده عشان المندوب يبعت لوكشن أسرع وأدق
  const watchOrder = q.get('watch');
  if ((phone || rphone) && watchOrder) { const wo = [...(I.c[phone] || []), ...(I.r[rphone] || [])].find(o => o.id === watchOrder && o.status === 'accepted'); if (wo) watching[wo.id] = Date.now(); }
  const list = [], need = new Set(), needPub = new Set(), near = {}, seen = new Set();
  if (phone) for (const o of I.c[phone] || []) {
    seen.add(o.id); list.push(goneDrv(withOffers(o)));
    if (liveSt(o) && o.driverId) needPub.add(o.driverId);
    if (o.status === 'new') near[o.id] = { c: nearbyCount(o), d: nearbyList(o) };
  }
  if (rphone) for (const o of I.r[rphone] || []) {
    if (seen.has(o.id)) continue; seen.add(o.id);
    list.push(o.status === 'new' ? { ...forRecipient(o), offers: withOffers(o).offers } : forRecipient(o));
    if (o.status === 'new') near[o.id] = { c: nearbyCount(o), d: nearbyList(o) };
    if (liveSt(o) && o.driverId) need.add(o.driverId);
  }
  if (did) for (const o of I.d[did] || []) if (!seen.has(o.id)) { seen.add(o.id); list.push(forDriver(o, did)); }
  // الأوردرات المتاحة للمناديب: من محافظة المندوب بس، وأحدث 150
  const pool = !did ? [] : gv ? (I.n[gv.n] || []) : Object.values(I.n).flat().sort((a, b) => b.createdAt - a.createdAt);
  let cnt = 0;
  for (const o of pool) { if (cnt >= 150) break; if (seen.has(o.id)) continue; seen.add(o.id); cnt++; const { clientPhone, ...rest } = forDriver(o, did); list.push(rest); }
  list.sort((a, b) => b.createdAt - a.createdAt);
  const p = {};
  for (const o of list) if (o.status === 'accepted' && pos[o.id]) p[o.id] = pos[o.id];
  const hot = !!did && (I.d[did] || []).some(o => o.status === 'accepted' && Date.now() - (watching[o.id] || 0) < 15000);
  if (since === db.v) return { v: db.v, same: true, pos: p, nearby: near, watch: hot };
  const drivers = [...new Set([...need, ...needPub, did])].map(id => I.dm.get(id)).filter(Boolean)
    .map(d => { const r = need.has(d.id) ? { ...pub(d), selfie: d.selfie, idFront: d.idFront, idBack: d.idBack } : pub(d); if (d.id === did) r.instapay = d.instapay || ''; return r; });   // رقم إنستا باي بيظهر للمندوب نفسه بس
  const auth = (rphone ? '&rphone=' + encodeURIComponent(rphone) : '') + (phone ? '&phone=' + encodeURIComponent(phone) : '') + (did ? '&driver=' + did + '&token=' + encodeURIComponent(q.get('token') || '') : '');
  const lite = o => {
    const r = { ...o };
    if (o.proofPhoto) r.proofPhoto = '/api/img/proof/' + o.id + '?v=' + (o.proofAt || 1) + auth;
    if (o.payProof) r.payProof = '/api/img/pay/' + o.id + '?v=' + (o.payProofAt || 1) + auth;
    return r;
  };
  const dl = d => { const r = { ...d }; for (const k of ['selfie', 'idFront', 'idBack']) if (d[k]) r[k] = '/api/img/' + k + '/' + d.id + '?v=1' + auth; return r; };
  return { v: db.v, orders: list.map(lite), drivers: drivers.map(dl), pos: p, nearby: near, watch: hot };
}



// ===== تأكيد تلقائي لصورة التحويل (للعملاء الموثوقين فقط) =====
const INSTAPAY_NUMBER = process.env.INSTAPAY_NUMBER || '01021008698';
const INSTAPAY_NAME = process.env.INSTAPAY_NAME || 'محمد مندور';
const VERIFY_MODEL = process.env.VERIFY_MODEL || 'claude-sonnet-4-6';
const autoToday = phone => db.orders.filter(x => x.recipientPhone === phone && x.autoApproved && Date.now() - (x.autoAt || 0) < 86400000).length;
const notifyAdminPending = (o, why) => pushTo('admin', 'admin', { title: '💳 تحويل جديد مستني تأكيدك', body: (o.recipientName || o.clientName) + ' — ' + o.title + ' — ' + o.deliveryFee + ' ج.م' + (why ? ' (مراجعة يدوية: ' + why + ')' : ''), url: '/#admin', tag: 'pay-' + o.id });
const digits = v => String(v || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/\D/g, '');

// فحص نتيجة قراءة الصورة: بيرجّع null لو كله تمام، أو سبب الرفض
function checkProof(o, r) {
  if (!r || typeof r !== 'object') return 'مقدرناش نقرا الصورة';
  if (!r.is_transfer_screenshot || !r.success) return 'مش واضح إنها تحويل ناجح';
  if (r.looks_edited) return 'الصورة شكلها متعدّلة';
  if (!(Math.abs(Number(r.amount) - o.deliveryFee) < 0.01)) return 'المبلغ مش مطابق';
  const ph = digits(r.recipient_phone), nm = String(r.recipient_name || '');
  const nameOk = INSTAPAY_NAME.split(/\s+/).filter(t => t.length > 2).filter(t => nm.includes(t)).length >= 2;
  const phoneOk = ph.length >= 6 && digits(INSTAPAY_NUMBER).endsWith(ph.slice(-6));
  if (!phoneOk && !nameOk) return 'المستلم مش حسابنا';
  const t = Date.parse(r.datetime_iso);
  if (!t || t < (o.handedAt || o.chosenAt || 0) - 300000 || t > Date.now() + 300000 || Date.now() - t > 2700000) return 'وقت التحويل مش مناسب';
  const ref = String(r.reference || '').trim();
  if (ref.length < 6) return 'مفيش رقم عملية واضح';
  if (db.orders.some(x => x.id !== o.id && x.payRef === ref)) return 'رقم العملية اتستخدم قبل كده';
  return null;
}
function readProof(photo) {
  return new Promise(resolve => {
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(photo);
    if (!m) return resolve(null);
    const now = new Date(Date.now() + 2 * 3600000).toISOString().replace('Z', '+02:00');
    const prompt = 'دي لقطة شاشة من المفروض إنها تحويل إنستا باي أو محفظة في مصر. الوقت الحالي في مصر: ' + now + '. رجّع JSON فقط من غير أي كلام تاني بالشكل: {"is_transfer_screenshot":bool,"success":bool,"amount":number|null,"recipient_phone":string|null,"recipient_name":string|null,"datetime_iso":"ISO 8601 بتوقيت مصر +02:00"|null,"reference":"رقم العملية/المرجع"|null,"note":string|null,"looks_edited":bool}. looks_edited=true لو فيه علامات تعديل (خطوط مش متناسقة، أرقام مختلفة الحجم، قص غريب). متخمّنش حاجة مش ظاهرة، حط null.';
    const body = JSON.stringify({ model: VERIFY_MODEL, max_tokens: 500, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }, { type: 'text', text: prompt }] }] });
    const req = https.request({ method: 'POST', hostname: 'api.anthropic.com', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-length': Buffer.byteLength(body) } }, res => {
      const ch = []; res.on('data', c => ch.push(c));
      res.on('end', () => { try { const t = JSON.parse(Buffer.concat(ch).toString()).content.map(c => c.text || '').join(''); resolve(JSON.parse(t.replace(/```json|```/g, '').trim())); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null)); req.setTimeout(30000, () => { req.destroy(); resolve(null); }); req.end(body);
  });
}

// ===== قراءة الصورة مجانًا بـ Tesseract (OCR) من غير مفتاح =====
const { execFile } = require('child_process'), os = require('os');
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, 'يناير': 1, 'فبراير': 2, 'مارس': 3, 'أبريل': 4, 'ابريل': 4, 'مايو': 5, 'يونيو': 6, 'يوليو': 7, 'أغسطس': 8, 'اغسطس': 8, 'سبتمبر': 9, 'أكتوبر': 10, 'اكتوبر': 10, 'نوفمبر': 11, 'ديسمبر': 12 };
const latin = v => String(v || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
// بيحوّل نص الصورة لنفس شكل نتيجة القراءة، وأي حاجة مش واضحة بتبقى null (فيروح للمراجعة اليدوية)
function parseProofText(raw, fee) {
  const t = latin(raw), low = t.toLowerCase();
  const out = { is_transfer_screenshot: /instapay|انستا|إنستا|تحويل|transfer|تم الارسال|sent/i.test(t), success: false, amount: null, recipient_phone: null, recipient_name: t, datetime_iso: null, reference: null, looks_edited: false };
  out.success = /نجح|ناجح|تمت|successful|success|completed|تم التحويل|تم الارسال|تم الإرسال/i.test(t) && !/فشل|failed|rejected|مرفوض|declined/i.test(t);
  // المبلغ: أرقام جنب ج.م / EGP أو أي رقم، ولو فيه رقم بيساوي سعر التوصيل نعتمده
  const nums = [...t.matchAll(/(\d{1,6}(?:[.,]\d{1,2})?)/g)].map(m => Number(m[1].replace(',', '.'))).filter(n => n > 0);
  const near = [...t.matchAll(/(?<!\d)(\d{1,6}(?:[.,]\d{1,2})?)(?!\d)\s*(?:ج\.?\s?م|جنيه|egp|le(?![a-z]))|(?:egp|le(?![a-z])|ج\.?\s?م|جنيه)\s*(\d{1,6}(?:[.,]\d{1,2})?)(?!\d)/gi)].map(m => Number((m[1] || m[2]).replace(',', '.')));
  out.amount = near.includes(fee) ? fee : (near[0] != null ? near[0] : (nums.includes(fee) ? fee : null));
  // المستلم: رقمنا أو آخر 6 أرقام منه (حتى لو متخبّي بنجوم)
  const myTail = digitsOnly(INSTAPAY_NUMBER).slice(-6), compact = t.replace(/[\s\-*•x]/gi, '');
  if (compact.includes(myTail) || new RegExp('[*•x]{2,}\\s?' + myTail.slice(-4)).test(t)) out.recipient_phone = INSTAPAY_NUMBER;
  // رقم العملية: أطول رقم 9-20 خانة مش رقم موبايل
  const longs = [...t.matchAll(/\d{9,20}/g)].map(m => m[0]).filter(x => !(x.length === 11 && x.startsWith('01')) && !(x.length === 12 && x.startsWith('201')));
  if (longs.length) out.reference = longs.sort((a, b) => b.length - a.length)[0];
  // التاريخ والوقت
  let y, mo, d;
  let m = /(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/.exec(t);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/.exec(t))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /(\d{1,2})\s+([A-Za-z\u0600-\u06FF]{3,9})\.?,?\s+(\d{4})/.exec(t)) && MONTHS[m[2].toLowerCase().slice(0, m[2].match(/^[A-Za-z]/) ? 3 : 20)]) { d = +m[1]; mo = MONTHS[m[2].toLowerCase().slice(0, m[2].match(/^[A-Za-z]/) ? 3 : 20)]; y = +m[3]; }
  const tm = /(\d{1,2}):(\d{2})(?::\d{2})?\s*([APap]\.?[Mm]\.?|ص|م)?/.exec(t);
  if (y && tm && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
    let h = +tm[1]; const ap = (tm[3] || '').toLowerCase();
    if ((ap.startsWith('p') || ap === 'م') && h < 12) h += 12; if ((ap.startsWith('a') || ap === 'ص') && h === 12) h = 0;
    if (h < 24 && +tm[2] < 60) out.datetime_iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${tm[2]}:00+02:00`;
  }
  return out;
}
const digitsOnly = v => String(v || '').replace(/\D/g, '');
function ocrText(photo) {
  return new Promise(resolve => {
    const m = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/.exec(photo);
    if (!m) return resolve(null);
    const f = path.join(os.tmpdir(), 'proof-' + crypto.randomBytes(6).toString('hex') + '.' + (m[1] === 'jpg' ? 'jpeg' : m[1]));
    try { fs.writeFileSync(f, Buffer.from(m[2], 'base64')); } catch (e) { return resolve(null); }
    execFile('tesseract', [f, 'stdout', '-l', 'ara+eng', '--psm', '6'], { timeout: 40000, maxBuffer: 5 * 1024 * 1024 }, (err, out) => {
      fs.unlink(f, () => { });
      resolve(err ? null : out);
    });
  });
}
const ocrProof = async o => { const txt = await ocrText(getImg(o.payProof)); return txt ? parseProofText(txt, o.deliveryFee) : null; };

async function verifyProof(id) {
  const o = db.orders.find(x => x.id === id);
  if (!o || o.status !== 'pending' || !o.payProof) return;
  let why;
  try { const r = process.env.ANTHROPIC_API_KEY ? await readProof(getImg(o.payProof)) : await ocrProof(o); why = checkProof(o, r); if (!why) o.payRef = String(r.reference).trim(); } catch (e) { why = 'خطأ في القراءة'; }
  if (why) { o.autoNote = why; touch(); return notifyAdminPending(o, why); }
  o.status = 'accepted'; o.clientPaid = true; o.acceptedAt = Date.now(); o.autoApproved = true; o.autoAt = o.acceptedAt; delete o.autoNote; touch();
  pushTo('driver', o.driverId, { title: '✅ المستلم حوّل، ابدأ الأوردر', body: o.title, tag: 'go-' + o.id });
  pushTo('admin', 'admin', { title: '✅ اتأكد تلقائي (قراءة الصورة)', body: o.clientName + ' — ' + o.title + ' — ' + o.deliveryFee + ' ج.م', url: '/#admin', tag: 'pay-' + o.id });
}

// ===== إشعارات الموبايل (Web Push) من غير مكتبات =====
db.push = db.push || [];
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
let vapid;
try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch (e) {
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), j = kp.publicKey.export({ format: 'jwk' });
  vapid = { priv: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), pub: Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('base64url') };
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid)); } catch (e2) { console.error('VAPID:', e2.message); }
}
const save = () => { clearTimeout(timer); timer = setTimeout(flush, 400); };
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const b64u = b => Buffer.from(b).toString('base64url');
function encryptPush(sub, payload) {
  const ua = Buffer.from(sub.keys.p256dh, 'base64url'), auth = Buffer.from(sub.keys.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(ua);
  const ikm = hmac(hmac(auth, secret), Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub, Buffer.from([1])]));
  const salt = crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const hdr = Buffer.alloc(21); salt.copy(hdr, 0); hdr.writeUInt32BE(4096, 16); hdr[20] = 65;
  return Buffer.concat([hdr, asPub, ct]);
}
function vapidAuth(endpoint) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:' + (process.env.VAPID_EMAIL || 'admin@fi-elsekka.app') }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: vapid.priv, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + vapid.pub;
}
function sendPush(entry, msg) {
  try {
    const body = encryptPush(entry.sub, JSON.stringify(msg)), u = new URL(entry.sub.endpoint);
    const req = https.request({
      method: 'POST', hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers: {
        'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, TTL: '3600', Urgency: 'high', Authorization: vapidAuth(entry.sub.endpoint)
      }
    }, r => {
      r.resume();
      if (r.statusCode === 404 || r.statusCode === 410) { db.push = db.push.filter(x => x !== entry); save(); }
    });
    req.on('error', () => { }); req.setTimeout(10000, () => req.destroy()); req.end(body);
  } catch (e) { console.error('push:', e.message); }
}
const pushTo = (role, key, msg) => db.push.filter(x => x.role === role && x.key === key).forEach(x => sendPush(x, msg));
// أوردر جديد: لكل المناديب، ولو موقع المندوب معروف ومعدّي 8 كم منبعتلوش
const pushDrivers = (msg, o) => { const dm = new Map(db.drivers.map(d => [d.id, d])), og = o && (govOf(o.area) || {}).n; db.push.filter(x => x.role === 'driver').forEach(x => { const p = online[x.key], d = dm.get(x.key); if (d && d.suspended) return; if (o && isLive(p)) { if (distKm(p, srcPt(o)) > 8) return; } else if (og && d && d.gov && d.gov !== og) return; sendPush(x, msg); }); };

const routes = {
  'GET /api/vapid': () => ({ key: vapid.pub }),

  // صفحة المستلم: بيشوف اسم الأوردر ويحدد موقعه بنفسه
  'GET /api/recv-info': (b, q, req) => {
    limit('ri' + clientIp(req), 60, 60000);
    const o = db.orders.find(x => x.recvToken && x.recvToken === q.get('token'));
    if (!o || o.status === 'delivered') fail(404, 'اللينك ده منتهي أو غلط');
    return { title: o.title, name: o.recipientName || '', phone: o.recipientPhone || '', done: !o.locPending };
  },
  'POST /api/recv/location': (b, q, req) => {
    limit('rl2' + clientIp(req), 30, 60000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status === 'delivered') fail(409, 'الأوردر اتسلّم');
    if (!isNum(b.lat) || !isNum(b.lng) || !inBounds(b.lat, b.lng)) fail(400, 'موقعك برّه مصر');
    o.lat = b.lat; o.lng = b.lng; delete o.locPending; o.recvLocAt = Date.now(); touch();
    if (o.driverId) pushTo('driver', o.driverId, { title: '📍 المستلم حدّد موقعه', body: o.title + ' — افتح الأوردر وروحله', tag: 'rloc-' + o.id });
    pushTo('client', o.clientPhone, { title: '📍 المستلم حدّد موقعه', body: o.title, tag: 'rloc-' + o.id });
    return { ok: true };
  },
  'POST /api/recv-loc': (b, q, req) => {
    limit('rl' + clientIp(req), 20, 60000);
    const o = db.orders.find(x => x.recvToken && x.recvToken === b.token);
    if (!o || o.status === 'delivered') fail(404, 'اللينك ده منتهي أو غلط');
    if (!isNum(b.lat) || !isNum(b.lng) || !inBounds(b.lat, b.lng)) fail(400, 'موقعك برّه مصر');
    o.lat = b.lat; o.lng = b.lng; delete o.locPending; o.recvLocAt = Date.now(); touch();
    if (o.driverId) pushTo('driver', o.driverId, { title: '📍 المستلم حدّد موقعه', body: o.title + ' — افتح الأوردر وروحله', tag: 'rloc-' + o.id });
    pushTo('client', o.clientPhone, { title: '📍 المستلم حدّد موقعه', body: o.title, tag: 'rloc-' + o.id });
    return { ok: true };
  },

  // المستلم بيأكّد إنه استلم الأوردر فعلًا (مش بس المندوب بيقول سلّمت)
  'POST /api/recv/confirm': (b, q, req) => {
    limit('rc' + clientIp(req), 30, 60000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'handed') fail(409, 'المندوب لسه ما ضغطش تم التسليم');
    o.status = 'delivered'; o.deliveredAt = Date.now(); o.recvConfirmedAt = o.deliveredAt;
    o.commission = r2(o.deliveryFee * COMMISSION); delete pos[o.id]; touch();
    pushTo('driver', o.driverId, { title: '✅ المستلم أكّد الاستلام', body: o.title + ' — رصيدك اتضاف', tag: 'rc-' + o.id });
    pushTo('client', o.clientPhone, { title: '🎉 وصل أوردرك', body: o.title, tag: 'done-' + o.id });
    return { ok: true };
  },
  // المستلم بيقارن سيلفي وبطاقة المندوب بالشخص اللي هيسلّمه، ويأكّد إنها مطابقة أو يبلّغ إنها مش مطابقة
  'POST /api/recv/drvcheck': (b, q, req) => {
    limit('dc' + clientIp(req), 30, 60000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (!o.driverId || !['pending', 'accepted', 'handed'].includes(o.status)) fail(409, 'مفيش مندوب تأكّد منه دلوقتي');
    const d = findDriver(o.driverId);
    if (b.ok) {
      o.drvOk = true; o.drvOkAt = Date.now(); touch();
      pushTo('driver', d.id, { title: '✅ المستلم أكّد بياناتك', body: o.title, tag: 'dok-' + o.id });
      pushTo('client', o.clientPhone, { title: '✅ المستلم أكّد بيانات المندوب', body: o.title, tag: 'dok-' + o.id });
      return { ok: true };
    }
    o.drvOk = false; o.drvOkAt = Date.now();
    if (!db.reports.some(r => r.orderId === o.id)) {
      db.reports.unshift({ id: newId('r'), orderId: o.id, orderTitle: o.title, driverId: d.id, driverName: d.name, driverPhone: d.phone, recipientName: o.recipientName, recipientPhone: o.recipientPhone, reason: 'بيانات المندوب مش مطابقة', text: 'المستلم بيقول إن السيلفي/البطاقة مش بتاعة الشخص اللي جاي', at: Date.now(), done: false });
      db.reports = db.reports.slice(0, 500);
      const who = new Set(db.reports.filter(r => r.driverId === d.id && !r.done).map(r => r.recipientPhone));
      if (who.size >= 3) d.suspended = true;
    }
    touch();
    pushTo('admin', 'admin', { title: '🚩 المستلم بيقول بيانات المندوب مش مطابقة', body: d.name + ' — ' + o.title, url: '/#admin', tag: 'dbad-' + o.id });
    pushTo('driver', d.id, { title: '⚠️ المستلم بيقول إن بياناتك مش مطابقة', body: o.title + ' — الإدارة هتراجع', tag: 'dbad-' + o.id });
    return { ok: true };
  },
  // المستلم بيقيّم المندوب بعد التسليم (مرة واحدة لكل أوردر)
  'POST /api/recv/rate': (b, q, req) => {
    limit('rt' + clientIp(req), 20, 60000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'delivered' || !o.driverId) fail(409, 'التقييم بعد التسليم بس');
    if (o.rating) fail(409, 'انت قيّمت المندوب قبل كده');
    const n = Math.round(Number(b.stars)); if (!(n >= 1 && n <= 5)) fail(400, 'التقييم من 1 لـ 5');
    const d = findDriver(o.driverId);
    o.rating = n; d.rs = (d.rs || 0) + n; d.rc = (d.rc || 0) + 1; touch();
    if (n <= 2) pushTo('admin', 'admin', { title: '⭐ تقييم ضعيف لمندوب', body: d.name + ' — ' + n + '/5 — ' + o.title, url: '/#admin', tag: 'rate-' + o.id });
    return { ok: true };
  },
  'POST /api/recv/deny': (b, q, req) => {
    limit('rd' + clientIp(req), 30, 60000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'handed') fail(409, 'مفيش تسليم مستني تأكيدك');
    o.status = 'accepted'; o.disputed = true; o.deniedAt = Date.now(); touch();
    pushTo('driver', o.driverId, { title: '⚠️ المستلم بيقول إنه لسه ماستلمش', body: o.title + ' — كلّمه وسلّمه', tag: 'deny-' + o.id });
    pushTo('admin', 'admin', { title: '⚠️ خلاف على تسليم أوردر', body: o.title + ' — المستلم بيقول ماستلمش', url: '/#admin', tag: 'deny-' + o.id });
    return { ok: true };
  },

  // المستلم بيحدد سعر التوصيل والبونص (قبل ما العميل يختار مندوب)
  'POST /api/recv/price': (b, q, req) => {
    limit('rp' + clientIp(req), 30, 60000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'new') fail(409, 'السعر اتقفل بعد ما المندوب اتختار');
    const fee = Number(b.fee), bonus = Number(b.bonus || 0);
    if (!isNum(fee) || fee <= 0 || fee > 5000 || !isNum(bonus) || bonus < 0 || bonus > 5000) fail(400, 'السعر مش صحيح');
    o.deliveryFee = fee; o.bonus = bonus; touch();
    return { ok: true };
  },

  // مفتاح تتبّع شخصي للمندوب (بيستخدمه تطبيق Traccar Client عشان الموقع يوصل والشاشة مقفولة)
  'POST /api/mytrack': b => {
    const d = authDriver(b);
    if (!d.trackKey) { d.trackKey = crypto.randomBytes(8).toString('hex'); save(); }
    return { key: d.trackKey };
  },

  // اشتراك الأدمن في إشعارات التحويلات (محمي بكلمة سر الحسابات)
  'POST /api/admin/push-subscribe': (b, q, req) => {
    needAdmin(req);
    const s = b.sub;
    if (!s || typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://') || !s.keys || !s.keys.p256dh || !s.keys.auth) fail(400, 'اشتراك الإشعارات غلط');
    db.push = db.push.filter(x => x.sub.endpoint !== s.endpoint);
    db.push.push({ role: 'admin', key: 'admin', sub: { endpoint: s.endpoint, keys: { p256dh: str(s.keys.p256dh, 200), auth: str(s.keys.auth, 100) } } });
    db.push = db.push.slice(-20000); save();
    return { ok: true };
  },

  'POST /api/push/subscribe': b => {
    const s = b.sub;
    if (!s || typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://') || !s.keys || !s.keys.p256dh || !s.keys.auth) fail(400, 'اشتراك الإشعارات غلط');
    let role, key;
    if (b.role === 'driver') { role = 'driver'; key = authDriver(b).id; }
    else { role = 'client'; key = str(b.phone, 11); if (!isPhone(key)) fail(400, 'رقم الموبايل مش صحيح'); }
    db.push = db.push.filter(x => x.sub.endpoint !== s.endpoint);
    db.push.push({ role, key, sub: { endpoint: s.endpoint, keys: { p256dh: str(s.keys.p256dh, 200), auth: str(s.keys.auth, 100) } } });
    db.push = db.push.slice(-20000); save();
    return { ok: true };
  },

  'GET /api/state': (b, q, req) => {
    const ph = q.get('phone') || q.get('rphone');
    if (ph) {   // نفس الـIP مايقدرش يجرّب أرقام كتير (منع تخمين أرقام العملاء)
      const k = 'ph' + clientIp(req), rec = hits[k] = (hits[k] && hits[k].set) ? hits[k] : Object.assign([], { set: new Set(), t0: Date.now() });
      if (Date.now() - rec.t0 > 3600000) { rec.set.clear(); rec.t0 = Date.now(); }
      rec.set.add(ph); if (rec.set.size > 60) fail(429, 'محاولات كتير، جرّب بعد شوية');
    }
    return state(q);
  },

  'POST /api/order': (b, q, req) => {
    const phone = str(b.clientPhone, 11), fee = b.deliveryFee == null ? 0 : b.deliveryFee, bonus = b.bonus || 0;
    if (str(b.clientName, 60).length < 2 || !isPhone(phone) || !str(b.title, 80) || str(b.address, 200).length < 5) fail(400, 'بيانات الأوردر ناقصة');
    // موقع المستلم اختياري: لو مش محدد، المستلم نفسه هيحدده بعد ما المندوب يستلم الأوردر
    const locPending = !(isNum(b.lat) && isNum(b.lng));
    if (!locPending && !inBounds(b.lat, b.lng)) fail(400, 'المكان برّه مصر');
    const areaName = (govOf(b.area) || fail(400, 'اختار المحافظة')).n;
    const dLat = locPending ? GCENTER[areaName].lat : b.lat, dLng = locPending ? GCENTER[areaName].lng : b.lng;
    if (!isNum(fee) || fee < 0 || fee > 5000 || !isNum(bonus) || bonus < 0 || bonus > 5000) fail(400, 'السعر مش صحيح');
    const rName = str(b.recipientName, 60), rPhone = str(b.recipientPhone, 11), pickupAddress = str(b.pickupAddress, 200);
    if (rName.length < 2 || !isPhone(rPhone)) fail(400, 'بيانات المستلم مش صحيحة');
    if (pickupAddress.length < 5) fail(400, 'اكتب عنوان المرسل (مكان الاستلام)');
    if (!isNum(b.pickupLat) || !isNum(b.pickupLng) || !inBounds(b.pickupLat, b.pickupLng)) fail(400, 'حدّد مكان الاستلام (مكان المرسل) على الخريطة جوه مصر');
    const order = {
      id: newId('o'), createdAt: Date.now(), clientName: str(b.clientName, 60), clientPhone: phone,
      title: str(b.title, 80), area: areaName, address: str(b.address, 200),
      lat: dLat, lng: dLng, locPending, recvToken: crypto.randomBytes(12).toString('hex'), deliveryFee: fee, bonus, recipientName: rName, recipientPhone: rPhone, pickupAddress, pickupLat: b.pickupLat, pickupLng: b.pickupLng, details: str(b.details, 500), needReceipt: !!b.needReceipt, status: 'new', driverId: null
    };
    db.orders.unshift(order); touch();
    sendWA(order, String(req.headers['x-forwarded-proto'] || 'https').split(',')[0] + '://' + String(req.headers.host || ''));   // واتساب تلقائي للمستلم (لو متفعّل)   // أوردر جديد ممكن يعلّم البحث مكان جديد
    pushDrivers({ title: '📦 أوردر جديد في ' + order.area, body: order.title, tag: 'new-' + order.id }, order);
    pushTo('client', rPhone, { title: '📦 في أوردر مطلوب ليك', body: order.title + ' من ' + order.clientName + ' — حدّد موقعك', url: '/#recv', tag: 'rnew-' + order.id });
    return { order };
  },

  'POST /api/cancel': b => {
    const o = findOrder(b.id);
    if (o.clientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'new' && o.status !== 'pending') fail(409, 'المندوب قبل الأوردر بالفعل');
    dropO(o); db.orders = db.orders.filter(x => x.id !== o.id); touch();
    return { ok: true };
  },

  'POST /api/register': b => {
    if (b.terms !== true) fail(400, 'لازم توافق على الشروط والأحكام');
    const name = str(b.name, 60), phone = str(b.phone, 11);
    if (name.split(/\s+/).length < 2 || !isPhone(phone)) fail(400, 'الاسم أو الرقم مش صحيح');
    if (![b.idFront, b.idBack, b.selfie].every(isImg)) fail(400, 'الصور ناقصة أو كبيرة');
    if (!/^\d{4}$/.test(String(b.pin))) fail(400, 'الرقم السري لازم يكون 4 أرقام');
    if (db.drivers.some(d => d.phone === phone)) fail(409, 'الرقم ده متسجل قبل كده، ادخل من "عندي حساب موثّق"');
    const instapay = cleanIP(b.instapay) || fail(400, 'اكتب رقم إنستا باي صحيح (رقم موبايل أو اسمك@instapay)');
    const salt = crypto.randomBytes(8).toString('hex'), did = newId('d');
    const d = { id: did, name, phone, instapay, gov: (govOf(b.gov) || {}).n || '', salt, pinHash: hashPin(String(b.pin), salt), tokens: [], idFront: putImg(did + '-idFront', b.idFront), idBack: putImg(did + '-idBack', b.idBack), selfie: putImg(did + '-selfie', b.selfie), verified: true, createdAt: Date.now(), payouts: [] };
    const token = newToken(d);
    db.drivers.push(d); touch();
    return { driver: pub(d), token };
  },

  'POST /api/login': b => {
    const phone = str(b.phone, 11), f = fails[phone] || { n: 0, until: 0 };
    if (f.until > Date.now()) fail(429, 'الحساب مقفول مؤقتًا بسبب محاولات غلط، جرّب بعد شوية');
    const d = db.drivers.find(x => x.phone === phone) || fail(404, 'مفيش حساب موثّق بالرقم ده');
    const ok = d.pinHash && /^\d{4}$/.test(String(b.pin)) && crypto.timingSafeEqual(Buffer.from(hashPin(String(b.pin), d.salt)), Buffer.from(d.pinHash));
    if (!ok) {
      f.n++;
      if (f.n >= 5) { f.until = Date.now() + 15 * 60000; f.n = 0; }
      fails[phone] = f;
      fail(403, 'الرقم السري غلط');
    }
    delete fails[phone];
    if (govOf(b.gov)) d.gov = govOf(b.gov).n;
    const token = newToken(d); touch();
    return { driver: pub(d), token };
  },

  // المندوب بيقدّم عرض سعر (بدل القبول المباشر)
  'POST /api/offer': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (d.suspended) fail(403, 'حسابك موقوف مؤقتًا بسبب بلاغات، كلّم الإدارة');
    if (o.status !== 'new') fail(409, 'الأوردر ده اتاخد أو اتلغى');
    if (!isNum(b.price) || b.price <= 0 || b.price > 5000) fail(400, 'السعر مش صحيح');
    o.offers = (o.offers || []).filter(x => x.driverId !== d.id);
    const vehicle = VEHICLES.includes(b.vehicle) ? b.vehicle : fail(400, 'اختار وسيلة المواصلات بتاعتك');
    if (o.wantVehicle && vehicle !== o.wantVehicle) fail(409, 'المستلم طالب وسيلة: ' + o.wantVehicle);
    o.offers.push({ driverId: d.id, price: b.price, vehicle, at: Date.now() });
    if (online[d.id]) online[d.id].vehicle = vehicle;
    if (isNum(b.lat) && isNum(b.lng)) setOnline(d.id, b.lat, b.lng, b.vehicle);
    touch();
    pushTo('client', o.recipientPhone, { url: '/#recv', title: '💰 عرض جديد على أوردرك', body: d.name + ' — ' + b.price + ' ج.م', tag: 'offer-' + o.id });
    return { ok: true };
  },

  // العميل بيختار مندوب، والسعر بيبقى سعر عرضه، وبعدها يحوّل
  // ===== شات مشفّر (طرف لطرف) بين المندوب والمستلم: السيرفر بيخزّن نص مشفّر بس =====
  'POST /api/otp/status': (b, q, req) => ({ need: !recvOk(req, String(b.phone || '')) }),
  'POST /api/otp/send': (b, q, req) => {
    const phone = String(b.phone || '');
    if (!isPhone(phone)) fail(400, 'رقم الموبايل مش صحيح');
    limit('os' + clientIp(req), 10, 3600000); limit('op' + phone, 3, 600000);
    if (otpOn() && db.orders.some(o => o.recipientPhone === phone || o.clientPhone === phone)) {
      const code = String(crypto.randomInt(100000, 1000000));
      otps.set(phone, { code, exp: Date.now() + 300000, tries: 0 });
      sendOtp(phone, code);
    }
    return { ok: true };
  },
  'POST /api/otp/verify': (b, q, req) => {
    limit('ov' + clientIp(req), 30, 600000);
    const phone = String(b.phone || ''), x = otps.get(phone);
    if (!x || x.exp < Date.now() || ++x.tries > 5) fail(400, 'الكود انتهى، اطلب كود جديد');
    if (String(b.code || '') !== x.code) fail(400, 'الكود غلط');
    otps.delete(phone);
    const exp = Date.now() + 90 * 86400000;
    return { cookie: 'rv' + phone + '=' + exp + '.' + otpSig(phone, exp) };
  },
  'POST /api/chat': (b, q, req) => {
    limit('ch' + clientIp(req), 120, 60000);
    const o = findOrder(b.id), role = b.role === 'driver' ? 'driver' : 'recv';
    if (role === 'driver') { if (o.driverId !== authDriver(b).id) fail(403, 'مش أوردرك'); }
    else if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    const chats = db.chats || (db.chats = {});
    for (const id of Object.keys(chats)) if (!db.orders.some(x => x.id === id && x.status !== 'delivered')) delete chats[id];
    if (!o.driverId || !['pending', 'accepted', 'handed'].includes(o.status)) fail(409, 'المحادثة مقفولة');
    let c = chats[o.id];
    if (!c || c.driverId !== o.driverId) c = chats[o.id] = { driverId: o.driverId, keys: {}, msgs: [] };   // مندوب جديد = محادثة جديدة
    if (typeof b.pub !== 'string' || !/^[A-Za-z0-9+/=]{80,140}$/.test(b.pub)) fail(400, 'مفتاح غلط');
    const other = role === 'driver' ? 'recv' : 'driver';
    c.seen = c.seen || {}; c.read = c.read || {};
    if (b.visible) {
      c.seen[role] = Date.now();   // أونلاين (من غير حفظ على القرص)
      if (c.msgs.some(m => m.from === other && m.at > (c.read[role] || 0))) { c.read[role] = Date.now(); touch(); }
    }
    if (c.keys[role] !== b.pub) { c.keys[role] = b.pub; touch(); }
    if (b.msg) {
      limit('cm' + o.id + role, 30, 60000);
      const { iv, ct } = b.msg;
      if (typeof iv !== 'string' || typeof ct !== 'string' || iv.length > 24 || ct.length > 3000) fail(400, 'رسالة غلط');
      c.msgs = [...c.msgs.slice(-199), { from: role, iv, ct, at: Date.now() }]; touch();
      if (role === 'recv') pushTo('driver', o.driverId, { title: '💬 رسالة من المستلم', body: o.title, tag: 'chat-' + o.id });
      else pushTo('client', o.recipientPhone, { title: '💬 رسالة من المندوب', body: o.title, tag: 'chat-' + o.id, url: '/#recv' });
    }
    return { peer: c.keys[other] || null, msgs: c.msgs, online: Date.now() - (c.seen[other] || 0) < 12000, peerRead: c.read[other] || 0 };
  },
  // المستلم بيحدد وسيلة المواصلات (فاضي = أي وسيلة)
  'POST /api/recv/vehicle': b => {
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'new') fail(409, 'المندوب اتحدد بالفعل');
    if (b.vehicle && !VEHICLES.includes(b.vehicle)) fail(400, 'وسيلة غير معروفة');
    o.wantVehicle = b.vehicle || ''; touch();
    return { ok: true };
  },

  'POST /api/choose': b => {
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'new') fail(409, 'الأوردر مش متاح للاختيار');
    const of = (o.offers || []).find(x => x.driverId === b.driverId) || fail(404, 'العرض ده مش موجود');
    if (o.wantVehicle && of.vehicle !== o.wantVehicle) fail(409, 'العرض ده بوسيلة غير اللي حددتها');
    findDriver(of.driverId);
    o.driverId = of.driverId; delete o.drvOk; delete o.drvOkAt; o.vehicle = of.vehicle || ''; o.deliveryFee = of.price; o.status = 'pending'; o.offers = []; o.chosenAt = Date.now();
    { let c; do { c = String(1000 + crypto.randomInt(9000)); } while (db.orders.some(x => x.status === 'pending' && x.payCode === c)); o.payCode = c; }
    touch();
    pushTo('driver', o.driverId, { title: '✅ العميل اختارك', body: o.title + ' — مستني المستلم يحوّل وبعدها تبدأ', tag: 'chosen-' + o.id });
    pushTo('client', o.recipientPhone, { title: '💳 حوّل تكلفة التوصيل', body: o.title + ' — ' + o.deliveryFee + ' ج.م قبل ما المندوب يستلم', url: '/#recv', tag: 'payr-' + o.id });
    return { ok: true };
  },

  // تم استلام الأوردر: ساعتها بس موقع العميل بالظبط بيظهر للمندوب
  'POST /api/pickup': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.driverId !== d.id || o.status !== 'accepted') fail(403, 'مش أوردرك');
    o.picked = true; o.pickedAt = Date.now(); touch();
    pushTo('client', o.clientPhone, { title: '📦 المندوب استلم أوردرك', body: 'جايلك في الطريق، تابعه على الخريطة', tag: 'pick-' + o.id });
    pushTo('client', o.recipientPhone, { title: '🚚 المندوب استلم أوردرك وجايلك', body: o.title + (o.locPending ? ' — حدّد موقعك' : ''), url: '/#recv', tag: 'rpick-' + o.id });
    return { ok: true };
  },

  'POST /api/pos': b => {
    const d = authDriver(b);
    if (!isNum(b.lat) || !isNum(b.lng)) fail(400, 'موقع غلط');
    setOnline(d.id, b.lat, b.lng, b.vehicle);
    const acc = isNum(b.acc) ? Math.round(b.acc) : null;
    for (const o of db.orders) if (o.driverId === d.id && o.status === 'accepted') pos[o.id] = { lat: b.lat, lng: b.lng, acc, t: Date.now() };
    return { ok: true };
  },

  'POST /api/proof': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.driverId !== d.id || o.status !== 'accepted') fail(403, 'مش أوردرك');
    if (!o.picked) fail(400, 'اضغط تم استلام الأوردر الأول');
    if (!isImg(b.photo)) fail(400, 'الصورة مش صالحة، صوّرها تاني');
    delImg(o.proofPhoto); o.proofPhoto = putImg('proof-' + o.id + '-' + Date.now(), b.photo); o.proofAt = Date.now(); touch();
    return { ok: true };
  },

  'POST /api/deliver': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.driverId !== d.id || o.status !== 'accepted') fail(403, 'مش أوردرك');
    if (o.needReceipt && !o.proofPhoto) fail(400, 'صوّر الفاتورة الأول');
    o.status = 'handed'; o.handedAt = Date.now(); delete o.disputed; touch();
    pushTo('client', o.recipientPhone, { title: '📦 المندوب بيقول إنه سلّمك الأوردر', body: o.title + ' — أكّد الاستلام وحوّل تكلفة التوصيل', url: '/#recv', tag: 'rhand-' + o.id });
    pushTo('client', o.clientPhone, { title: '⏳ المندوب سلّم الأوردر', body: o.title + ' — مستني تأكيد المستلم', tag: 'hand-' + o.id });
    return { ok: true };
  },

  // المندوب بيسيب/بيغيّر رقم إنستا باي اللي الإدارة هتحوّل عليه
  'POST /api/driver/instapay': b => {
    const d = authDriver(b), ip = cleanIP(b.instapay) || fail(400, 'رقم إنستا باي مش صحيح');
    const changed = d.instapay && d.instapay !== ip;
    d.instapay = ip; touch();
    if (changed && db.orders.some(o => o.driverId === d.id && o.status === 'delivered' && !o.paid))
      pushTo('admin', 'admin', { title: '⚠️ مندوب غيّر رقم إنستا باي', body: d.name + ' — الرقم الجديد: ' + ip, url: '/#admin', tag: 'ip-' + d.id });   // تنبيه أمان قبل أي تحويل
    return { ok: true };
  },

  'POST /api/payreq': b => {
    const d = authDriver(b), now = Date.now();
    if (!d.instapay) fail(400, 'سيب رقم إنستا باي الأول عشان الإدارة تحوّلك');
    for (const o of db.orders) if (o.driverId === d.id && o.status === 'delivered' && o.clientPaid && !o.paid && !o.payReq) { o.payReq = true; o.payReqAt = now; }
    touch();
    return { ok: true };
  },

  'POST /api/feedback': (b, q, req) => {
    const ip = clientIp(req);
    limit('fb' + ip, 5, 3600000);
    const text = str(b.text, 1000);
    if (text.length < 5) fail(400, 'اكتب رسالتك');
    db.feedback.unshift({ id: newId('f'), kind: b.kind === 'suggestion' ? 'suggestion' : 'complaint', name: str(b.name, 60), phone: str(b.phone, 11), text, at: Date.now(), done: false });
    db.feedback = db.feedback.slice(0, 500); touch();
    return { ok: true };
  },

  'POST /api/admin/feedback-done': (b, q, req) => {
    needAdmin(req);
    const f = db.feedback.find(x => x.id === b.id) || fail(404, 'مش موجود');
    f.done = !!b.value; touch();
    return { ok: true };
  },

  // المستلم يبلّغ عن المندوب (تأخير، معاملة سيئة، طلب فلوس زيادة...). البلاغ بيوصل للإدارة، ولو 3 مستلمين مختلفين بلّغوا المندوب بيتوقف تلقائي لحد ما الإدارة تراجع
  'POST /api/recv/report': (b, q, req) => {
    limit('rr' + clientIp(req), 10, 3600000);
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (!o.driverId || !['pending', 'accepted', 'handed', 'delivered'].includes(o.status)) fail(409, 'مفيش مندوب تبلّغ عنه لسه');
    if (db.reports.some(r => r.orderId === o.id)) fail(409, 'انت بلّغت عن المندوب ده قبل كده');
    const reason = str(b.reason, 60) || 'أخرى', text = str(b.text, 600);
    if (reason === 'أخرى' && text.length < 3) fail(400, 'اكتب سبب البلاغ');
    const d = findDriver(o.driverId);
    db.reports.unshift({ id: newId('r'), orderId: o.id, orderTitle: o.title, driverId: d.id, driverName: d.name, driverPhone: d.phone, recipientName: o.recipientName, recipientPhone: o.recipientPhone, reason, text, at: Date.now(), done: false });
    db.reports = db.reports.slice(0, 500);
    const who = new Set(db.reports.filter(r => r.driverId === d.id && !r.done).map(r => r.recipientPhone));
    if (who.size >= 3) d.suspended = true;
    touch();
    pushTo('admin', 'admin', { title: '🚩 بلاغ ضد مندوب', body: d.name + ' — ' + reason + ' — ' + o.title, url: '/#admin', tag: 'rep-' + o.id });
    return { ok: true };
  },
  'POST /api/admin/report-done': (b, q, req) => {
    needAdmin(req);
    const r = db.reports.find(x => x.id === b.id) || fail(404, 'مش موجود');
    r.done = !!b.value; touch();
    return { ok: true };
  },
  'POST /api/admin/suspend': (b, q, req) => {
    needAdmin(req);
    const d = findDriver(b.driverId); d.suspended = !!b.value;
    if (d.suspended) d.tokens = []; touch();
    return { ok: true };
  },

  'GET /api/admin': (b, q, req) => {
    needAdmin(req);
    return {
      orders: db.orders.filter(o => o.status === 'delivered').map(({ proofPhoto, ...rest }) => rest),
      pending: db.orders.filter(o => o.status === 'pending').map(o => ({ ...o, payProof: o.payProof ? '/api/img/pay/' + o.id + '?v=' + (o.payProofAt || 1) + '&a=' + admTok(o.id) : undefined })),
      drivers: db.drivers.map(d => ({ ...pub(d), instapay: d.instapay || '', gov: d.gov || '', suspended: !!d.suspended, reports: db.reports.filter(r => r.driverId === d.id).length })),
      feedback: db.feedback,
      reports: db.reports,
      places: db.places
    };
  },

  'POST /api/admin/pay': (b, q, req) => {
    needAdmin(req);
    const d = findDriver(b.driverId), now = Date.now();
    const list = db.orders.filter(o => o.driverId === d.id && o.status === 'delivered' && o.clientPaid && !o.paid);
    const amount = r2(list.reduce((s, o) => s + netOf(o), 0)), commission = r2(list.reduce((s, o) => s + cutOf(o), 0));
    if (!amount) fail(409, 'مفيش مستحقات');
    list.forEach(o => { o.paid = true; o.paidAt = now; });
    d.payouts.push({ amount, commission, orders: list.length, at: now }); touch();
    return { ok: true, amount, commission };
  },

  'POST /api/paid': b => {
    const o = findOrder(b.id);
    if (!o.recipientPhone || o.recipientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'pending') fail(409, 'التحويل اتأكد قبل كده');
    if (!isImg(b.photo)) fail(400, 'صورة التحويل مش صالحة، ارفع سكرين شوت JPG أو PNG');
    const h = crypto.createHash('sha256').update(b.photo).digest('hex');
    if (db.orders.some(x => x.payHash === h)) fail(409, 'الصورة دي اتستخدمت قبل كده، ارفع صورة التحويل الحالي');
    o.payHash = h;
    delImg(o.payProof); o.payProof = putImg('pay-' + o.id + '-' + Date.now(), b.photo); o.payProofAt = Date.now(); delete o.rejected; touch();
    if (isTrusted(o.recipientPhone) && process.env.AUTO_VERIFY !== 'off' && autoToday(o.recipientPhone) < 5) verifyProof(o.id).catch(e => { console.error('verify:', e); notifyAdminPending(o, 'خطأ في القراءة'); });
    else notifyAdminPending(o, '');
    return { ok: true };
  },

  'POST /api/admin/approve': (b, q, req) => {
    needAdmin(req);
    const o = findOrder(b.id);
    if (o.status !== 'pending') fail(409, 'الأوردر مش في انتظار تأكيد تحويل');
    o.status = 'accepted'; o.clientPaid = true; o.acceptedAt = Date.now(); touch();
    pushTo('driver', o.driverId, { title: '✅ التحويل اتأكد، ابدأ الأوردر', body: o.title, tag: 'go-' + o.id });
    return { ok: true };
  },

  'POST /api/admin/reject': (b, q, req) => {
    needAdmin(req);
    const o = findOrder(b.id);
    if (o.status !== 'pending') fail(409, 'الأوردر مش في انتظار تأكيد تحويل');
    delImg(o.payProof); delete o.payProof; o.rejected = true; o.wasRejected = true; touch();
    pushTo('client', o.recipientPhone, { title: '⚠️ التحويل اترفض', body: o.title + ' — ارفع صورة تحويل صحيحة', url: '/#recv', tag: 'rej-' + o.id });
    return { ok: true };
  },

  'POST /api/admin/clientpaid': (b, q, req) => {
    needAdmin(req);
    findOrder(b.id).clientPaid = !!b.value; touch();
    return { ok: true };
  },

  // أماكن محفوظة (مساكن، كمبوندات، علامات مشهورة) البحث بيدوّر عليها الأول وبيطلّعها بدقة
  'POST /api/admin/place': (b, q, req) => {
    needAdmin(req);
    const name = str(b.name, 80), lat = Number(b.lat), lng = Number(b.lng);
    if (name.length < 2) fail(400, 'اكتب اسم المكان');
    if (!isNum(lat) || !isNum(lng) || !inBounds(lat, lng)) fail(400, 'الإحداثيات مش صحيحة أو برّه مصر');
    const aliases = String(b.aliases || '').split(/[،,\n]/).map(x => str(x, 80)).filter(Boolean).slice(0, 10);
    db.places = db.places.filter(x => x.name !== name);
    db.places.push({ name, lat, lng, aliases, at: Date.now() });
    gcache.clear(); touch();
    return { ok: true, places: db.places };
  },

  'POST /api/admin/place-delete': (b, q, req) => {
    needAdmin(req);
    db.places = db.places.filter(x => x.name !== b.name);
    gcache.clear(); touch();
    return { ok: true, places: db.places };
  }
};

const MIME = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };

const SEC = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=(), payment=()',
  'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"
};
// ضغط gzip للنصوص الكبيرة (الصفحة والـ JSON) عشان التحميل يبقى أخف بكتير
function gz(res, status, headers, body, compressible = true) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const ae = String((res.req && res.req.headers['accept-encoding']) || '');
  if (compressible && buf.length > 1024 && /\bgzip\b/.test(ae)) {
    return zlib.gzip(buf, (e, z) => {
      if (e) { res.writeHead(status, headers); return res.end(buf); }
      res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }); res.end(z);
    });
  }
  res.writeHead(status, headers); res.end(buf);
}
function send(res, status, obj) {
  gz(res, status, { ...SEC, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(obj));
}

// تحميل صورة واحدة عند الطلب (صورة الأوردر / التحويل / سيلفي وبطاقة المندوب) بنفس صلاحيات الـ state
function handleImg(req, res, url) {
  try {
    const [, , , kind, rawId] = url.pathname.split('/'), id = decodeURIComponent(rawId || ''), q = url.searchParams, phone = q.get('phone') || '', rphone = q.get('rphone') || '';
    const dr = db.drivers.find(d => d.id === q.get('driver')), did = dr && (dr.tokens || []).includes(q.get('token')) ? dr.id : '';
    let data = null;
    if (kind === 'proof' || kind === 'pay') {
      const o = db.orders.find(x => x.id === id);
      if (o && ((phone && o.clientPhone === phone) || (rphone && o.recipientPhone === rphone) || (did && o.driverId === did) || (kind === 'pay' && q.get('a') && q.get('a') === admTok(o.id)))) data = kind === 'proof' ? o.proofPhoto : o.payProof;
    } else if (kind === 'selfie' || kind === 'idFront' || kind === 'idBack') {
      const d = db.drivers.find(x => x.id === id);
      if (d && ((did && did === d.id) || (rphone && db.orders.some(o => o.recipientPhone === rphone && o.driverId === d.id && (o.status === 'pending' || o.status === 'accepted' || o.status === 'handed'))))) data = d[kind];
    }
    data = getImg(data);
    const m = typeof data === 'string' && /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/.exec(data);
    if (!m) { res.writeHead(404, SEC); return res.end(); }
    res.writeHead(200, { ...SEC, 'Content-Type': m[1], 'Cache-Control': (kind === 'selfie' || kind === 'idFront' || kind === 'idBack' || kind === 'pay') ? 'no-store' : 'private, max-age=86400' });
    res.end(Buffer.from(m[2], 'base64'));
  } catch (e) { res.writeHead(500); res.end(); }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('الطلب كبير'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); }
      catch (e) { reject(Object.assign(new Error('طلب غلط'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// إعدادات الخرائط من متغيرات البيئة (GOOGLE_MAPS_API_KEY, TILE_URL, SAT_URL, TILE_ATTR)
function mapConfig(res) {
  const cfg = {
    googleKey: process.env.GOOGLE_MAPS_BROWSER_KEY || process.env.GOOGLE_MAPS_API_KEY || '',
    mapId: process.env.GOOGLE_MAP_ID || '',
    street: process.env.TILE_URL || '',
    sat: process.env.SAT_URL || '',
    attr: process.env.TILE_ATTR || ''
  };
  res.writeHead(200, { ...SEC, 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end('window.MAPCFG=' + JSON.stringify(cfg) + ';window.GOVS=' + JSON.stringify(GOVS) + ';');
}

// حساب مسار الطرق الفعلي من Google Routes API
function handleRoute(req, res, url) {
  const key = process.env.GOOGLE_MAPS_API_KEY || '';
  const q = new URLSearchParams(url.search);
  const oLat = Number(q.get('olat')), oLng = Number(q.get('olng'));
  const dLat = Number(q.get('dlat')), dLng = Number(q.get('dlng'));
  if (!key || !isNum(oLat) || !isNum(oLng) || !isNum(dLat) || !isNum(dLng)) {
    return send(res, 200, { fallback: true });
  }

  const payload = JSON.stringify({
    origin: { location: { latLng: { latitude: oLat, longitude: oLng } } },
    destination: { location: { latLng: { latitude: dLat, longitude: dLng } } },
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE'
  });

  const apiReq = https.request('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline'
    }
  }, apiRes => {
    let raw = '';
    apiRes.on('data', c => raw += c);
    apiRes.on('end', () => {
      try {
        const j = JSON.parse(raw);
        const r = j.routes && j.routes[0];
        if (!r || !r.polyline) return send(res, 200, { fallback: true });
        send(res, 200, {
          encodedPolyline: r.polyline.encodedPolyline,
          distanceMeters: r.distanceMeters || 0,
          duration: r.duration || ''
        });
      } catch (e) {
        send(res, 200, { fallback: true });
      }
    });
  });

  apiReq.on('error', () => send(res, 200, { fallback: true }));
  apiReq.write(payload);
  apiReq.end();
}

// ===== البحث عن عنوان (نسخة دقيقة) =====
// تطبيع عربي (أ/إ/آ، ة/ه، ى/ي، أرقام، "ال") + تجاهل كلمات زي "شارع/عمارة/بجوار" + أكتر من مصدر بالتوازي
// (جوجل لو فيه مفتاح، Photon، Nominatim، وOverpass اللي بيدوّر على اسم الشارع/المكان بالاسم العربي مباشرة)
// وبعدين ترتيب النتايج بمدى تطابقها مع اللي العميل كتبه (مع تسامح مع الأخطاء الإملائية البسيطة).
const gcache = new Map();
let geoSlot = 0;
const GCENTER = Object.fromEntries(GOVS.map(g => [g.n, { lat: g.lat, lng: g.lng }]));
const getJSON = (u, opt = {}) => new Promise(resolve => {
  let r;
  try {
    r = https.request(u, { method: opt.method || 'GET', headers: { 'User-Agent': 'fi-elsekka/1.0 (delivery app, Port Said)', 'Accept-Language': 'ar', ...(opt.headers || {}) } }, res => {
      const ch = []; res.on('data', c => ch.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString())); } catch (e) { resolve(null); } });
    });
  } catch (e) { return resolve(null); }
  r.on('error', () => resolve(null)); r.setTimeout(opt.timeout || 9000, () => { r.destroy(); resolve(null); });
  if (opt.body) r.write(opt.body);
  r.end();
});
const inBounds = (lat, lng) => lat >= BOUNDS.south && lat <= BOUNDS.north && lng >= BOUNDS.west && lng <= BOUNDS.east;

/* ----- تطبيع النص العربي ----- */
const AR_DIGITS = s => String(s || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
const MONTHS_N = 'يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|يوليه|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر';
function normAr(s) {
  return AR_DIGITS(s).toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/بور\s+(?=سعيد|فواد)/g, 'بور')                                   // "بور سعيد" = "بورسعيد"
    .replace(new RegExp('(\\d+)\\s*(' + MONTHS_N + ')', 'g'), '$1$2')          // "26 يوليو" = كلمة واحدة
    .replace(/\s+/g, ' ').trim();
}
const NOISE = new Set(('شارع ش ش. عماره برج رقم بجوار بجانب امام خلف قدام ورا الدور دور شقه محل منطقه حي قسم مدينه محافظه ' +
  'بورسعيد بورفواد مصر عند علي في من الي ال تقاطع ناصيه مع و').split(' '));
const stem = t => (t.length > 4 && t.startsWith('ال') ? t.slice(2) : t);
function geoParse(q) {
  const words = normAr(q).split(' ').filter(Boolean);
  const nums = words.filter(w => /^\d+$/.test(w));
  const tokens = words.filter(w => !/^\d+$/.test(w) && !NOISE.has(w) && w.length > 1).map(stem);
  return { tokens, nums };
}
function lev(a, b) {   // مسافة التعديل (للأخطاء الإملائية)
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// نسبة تطابق كلمات العميل مع نص النتيجة (0 → 1)
// كلمات عامة (مساكن، مسجد، صيدلية...): وزنها قليل، لأن الاسم المميّز هو اللي بيحدد المكان (الفيروز، الزهور...)
const GENERIC = new Set('مساكن مجمع كمبوند مشروع مدرسه مسجد جامع صيدليه مستشفي عياده مطعم كافيه محطه مركز نادي ميدان كوبري حديقه منطقه سوق بنزينه قطعه مربع'.split(' '));
const wOf = t => (GENERIC.has(t) ? 0.35 : 1);
function textScore(tokens, candText) {
  if (!tokens.length) return 0;
  const words = normAr(candText).split(' ').map(stem);
  let hit = 0, total = 0;
  for (const t of tokens) {
    const w = wOf(t); total += w;
    if (words.includes(t)) hit += w;
    else if (t.length >= 4 && words.some(x => x.length >= 4 && (x.startsWith(t) || t.startsWith(x)))) hit += 0.75 * w;
    else if (t.length >= 5 && words.some(x => x.length >= 5 && lev(x, t) <= 1)) hit += 0.8 * w;
  }
  return hit / total;
}
// أهم كلمة في العنوان (الاسم المميّز مش الكلمة العامة)
const keyTokens = tokens => tokens.slice().sort((a, b) => (wOf(b) - wOf(a)) || (b.length - a.length));

/* ----- أماكن محفوظة ومتعلَّمة من الأوردرات (ده اللي بيحل الأماكن اللي OpenStreetMap مش عارفها زي "مساكن الفيروز") ----- */
db.places = db.places || [];
function localSearch(p, label, area) {
  const out = [];
  if (!p.tokens.some(t => !GENERIC.has(t))) return out;
  // 1) أماكن ضافها الأدمن بإيده: أدق مصدر
  for (const pl of db.places) {
    const ts = textScore(p.tokens, pl.name + ' ' + (pl.aliases || []).join(' '));
    if (ts >= 0.7) out.push({ name: pl.name, lat: pl.lat, lng: pl.lng, kind: 'poi', trust: true, src: 'saved' });
  }
  // 2) أماكن اتعلّمت من أوردرات حقيقية: لازم عميلين مختلفين يحطّوا الدبوس في نفس المنطقة (150 متر)
  const groups = [];
  for (const o of db.orders) {
    if (!isNum(o.lat) || !isNum(o.lng) || !o.address || !inBounds(o.lat, o.lng) || (area && (govOf(o.area) || {}).n !== area)) continue;
    if (textScore(p.tokens, o.address) < 0.7) continue;
    const g = groups.find(x => distKm(x.c, o) < 0.15);
    if (g) { g.list.push(o); g.phones.add(o.clientPhone); } else groups.push({ c: { lat: o.lat, lng: o.lng }, list: [o], phones: new Set([o.clientPhone]) });
  }
  const g = groups.filter(x => x.phones.size >= 2).sort((a, b) => b.list.length - a.list.length)[0];
  if (g) {
    const med = k => { const v = g.list.map(o => o[k]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
    out.push({ name: label, lat: med('lat'), lng: med('lng'), kind: 'poi', trust: true, src: 'learned' });   // الاسم من كلام العميل نفسه، مش من عنوان عميل تاني
  }
  return out;
}

/* ----- المصادر ----- */
async function googleSearch(text, bb = BOUNDS) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return [];
  const j = await getJSON('https://maps.googleapis.com/maps/api/geocode/json?language=ar&region=eg&components=country:EG&bounds=' + bb.south + ',' + bb.west + '%7C' + bb.north + ',' + bb.east + '&address=' + encodeURIComponent(text) + '&key=' + key);
  return ((j && j.results) || []).map(r => {
    const lt = r.geometry.location_type, good = !r.partial_match && (lt === 'ROOFTOP' || lt === 'RANGE_INTERPOLATED');
    return { name: r.formatted_address, lat: r.geometry.location.lat, lng: r.geometry.location.lng, kind: good ? 'house' : 'area', trust: good, src: 'google' };
  });
}
async function photonSearch(text, ac, bb = BOUNDS) {
  const j = await getJSON('https://photon.komoot.io/api/?limit=8&lat=' + ac.lat + '&lon=' + ac.lng + '&bbox=' + [bb.west, bb.south, bb.east, bb.north].join(',') + '&q=' + encodeURIComponent(text));
  return ((j && j.features) || []).map(f => {
    const p = f.properties || {}, c = (f.geometry && f.geometry.coordinates) || [];
    const kind = p.housenumber || p.osm_key === 'building' ? 'house' : ['amenity', 'shop', 'tourism', 'office', 'leisure', 'healthcare', 'craft'].includes(p.osm_key) ? 'poi' : p.osm_key === 'highway' ? 'street' : 'area';
    const name = [p.housenumber, p.name, p.street, p.district || p.locality, p.city].filter(Boolean).join('، ');
    return { name, lat: Number(c[1]), lng: Number(c[0]), kind, src: 'photon' };
  });
}
async function nominatimSearch(text, bb = BOUNDS) {
  const wait = geoSlot + 1100 - Date.now(); geoSlot = Math.max(Date.now(), geoSlot + 1100);   // OpenStreetMap: طلب واحد في الثانية
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  const j = await getJSON('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&accept-language=ar&countrycodes=eg&bounded=1&viewbox=' + [bb.west, bb.north, bb.east, bb.south].join(',') + '&q=' + encodeURIComponent(text));
  return (Array.isArray(j) ? j : []).map(r => {
    const kind = Number(r.place_rank) >= 28 || r.category === 'building' ? 'house' : ['amenity', 'shop', 'tourism', 'office', 'leisure'].includes(r.category) ? 'poi' : r.category === 'highway' ? 'street' : 'area';
    return { name: r.display_name, lat: Number(r.lat), lng: Number(r.lon), kind, src: 'osm' };
  });
}
// Overpass: بيدوّر بالاسم العربي نفسه (بيتسامح مع أ/إ/ا و ة/ه و ى/ي) جوه مصر، وبيدوّر على رقم العمارة لو متسجّل
const reAr = t => t.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&').replace(/ا/g, '[اأإآ]').replace(/ه/g, '[هة]').replace(/ي/g, '[يىئ]').replace(/و/g, '[وؤ]').replace(/^(\d+)/, '$1 ?');
async function overpassSearch(tokens, nums, gb = BOUNDS) {
  const toks = tokens.filter(t => t.length >= 3).slice(0, 2);   // الأهم الأول (الاسم المميّز قبل الكلمة العامة)
  if (!toks.length) return [];
  const bb = gb.south + ',' + gb.west + ',' + gb.north + ',' + gb.east;
  const nameKey = '[~"^name(:ar)?$"~"';
  let q = '[out:json][timeout:12];(nwr' + toks.map(t => nameKey + reAr(t) + '"]').join('') + '(' + bb + ');';
  if (nums.length) q += 'nwr["addr:housenumber"="' + nums[0].replace(/\D/g, '') + '"][~"^addr:street(:ar)?$"~"' + reAr(toks[0]) + '"](' + bb + ');';
  q += ');out center tags 40;';
  const body = 'data=' + encodeURIComponent(q), hdr = { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) };
  let j = await getJSON('https://overpass-api.de/api/interpreter', { method: 'POST', headers: hdr, body, timeout: 14000 });
  if (!j) j = await getJSON('https://overpass.kumi.systems/api/interpreter', { method: 'POST', headers: hdr, body, timeout: 14000 });
  const out = [];
  for (const el of (j && j.elements) || []) {
    const t = el.tags || {}, lat = el.lat != null ? el.lat : el.center && el.center.lat, lng = el.lon != null ? el.lon : el.center && el.center.lon;
    const nm = t['name:ar'] || t.name, st = t['addr:street:ar'] || t['addr:street'];
    if (lat == null || lng == null || (!nm && !t['addr:housenumber'])) continue;
    const kind = t['addr:housenumber'] ? 'house' : t.highway ? 'street' : t.place ? 'area' : (t.amenity || t.shop || t.tourism || t.office || t.building || t.leisure) ? 'poi' : 'area';
    const name = t['addr:housenumber'] ? [t['addr:housenumber'], st || nm, t['addr:suburb'], t['addr:city']].filter(Boolean).join('، ') : [nm, st, t['addr:suburb'] || t['is_in']].filter(Boolean).join('، ');
    out.push({ name, lat: Number(lat), lng: Number(lng), kind, src: 'overpass' });
  }
  return out;
}

/* ----- التجميع والترتيب ----- */
// من الأدق للأقرب: العنوان كامل، بعدين من غير الأرقام، بعدين أطول كلمتين، بعدين أطول كلمة
function geoVariants(q, area, p) {
  const full = AR_DIGITS(q).replace(/[،,؛;]+/g, ' ').replace(/\s+/g, ' ').trim();
  const w = keyTokens(p.tokens);
  const list = [full, p.tokens.join(' '), w.slice(0, 2).join(' '), w[0] || ''];
  return [...new Set(list.filter(x => x && x.length >= 3))].slice(0, 4)
    .map(x => (x.includes(area) ? x : x + ' ' + area));
}
const KIND_BONUS = { house: 0.15, poi: 0.1, street: 0.03, area: 0 };
async function handleGeocode(req, res, url) {
  try {
    const ip = clientIp(req);
    limit('geo' + ip, 40, 60000);
    const q = str(url.searchParams.get('q'), 150), gv = govOf(url.searchParams.get('area')) || govOf('القاهرة'), area = gv.n, bb = { south: gv.b[0], north: gv.b[1], west: gv.b[2], east: gv.b[3] };
    if (q.length < 3) return send(res, 200, { results: [], exact: false });
    const ck = area + '|' + normAr(q), hit = gcache.get(ck);
    if (hit && Date.now() - hit.t < 86400000) return send(res, 200, hit.v);

    const ac = GCENTER[area], p = geoParse(q), vs = geoVariants(q, area, p);
    let all = [], best = 0;
    // الأول: الأماكن المحفوظة والمتعلَّمة (لو لقينا مكان مؤكد منها، مش محتاجين نسأل حد بره)
    for (const r of localSearch(p, q, area)) { r.ts = 1; r.score = 2; all.push(r); best = 1; }
    const key = keyTokens(p.tokens);
    for (let i = 0; i < vs.length && best < 0.6; i++) {
      const jobs = [googleSearch(vs[i], bb), photonSearch(vs[i], ac, bb), nominatimSearch(vs[i], bb)];
      if (i === 0) jobs.push(overpassSearch(key, p.nums, bb));
      else if (i === vs.length - 1 || i === 2) jobs.push(overpassSearch(key.slice(0, 1), [], bb));
      const got = (await Promise.all(jobs.map(j => j.catch(() => [])))).flat()
        .filter(r => r && isNum(r.lat) && isNum(r.lng) && inBox(r.lat, r.lng, bb));
      for (const r of got) {
        const ts = r.trust ? Math.max(0.7, textScore(p.tokens, r.name)) : textScore(p.tokens, r.name);
        const near = distKm(ac, r) <= 8 ? 0.06 : 0;
        r.score = Math.min(1, ts + (ts > 0.3 ? KIND_BONUS[r.kind] || 0 : 0)) + near;
        r.ts = ts;
        best = Math.max(best, ts);
      }
      all = all.concat(got);
    }
    // شيل المكرر (نفس المكان تقريبًا) وخد الأحسن
    all.sort((a, b) => b.score - a.score);
    const seen = [], results = [];
    for (const r of all) {
      if (seen.some(s => distKm(s, r) < 0.06 && (normAr(s.name) === normAr(r.name) || s.kind === r.kind))) continue;
      seen.push(r);
      results.push({ name: r.name, lat: r.lat, lng: r.lng, kind: r.kind, exact: (r.trust || (r.ts >= 0.6 && (r.kind === 'house' || r.kind === 'poi'))) && r.ts >= 0.5 });
      if (results.length >= 5) break;
    }
    const v = { results, exact: !!(results[0] && results[0].exact) };
    if (results.length) { if (gcache.size > 500) gcache.delete(gcache.keys().next().value); gcache.set(ck, { t: Date.now(), v }); }
    send(res, 200, v);
  } catch (e) { send(res, e.status || 500, { error: e.status ? e.message : 'تعذّر البحث عن العنوان' }); }
}

// صفحة المستلم (بتتفتح من اللينك اللي بيوصله على الواتساب)
const RECV_PAGE = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>في السكة | حدّد موقعك</title>
<style>body{margin:0;font-family:Tahoma,system-ui,sans-serif;background:#f6fafc;color:#172a2f;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
.c{background:#fff;border:1px solid #dbe8ef;border-radius:20px;padding:24px;max-width:420px;width:100%;text-align:center;box-shadow:0 6px 20px rgba(8,48,77,.08)}
h1{font-size:22px;margin:0 0 8px;color:#08304d}p{line-height:1.7;color:#4b5b60}button{width:100%;min-height:52px;border:0;border-radius:14px;background:linear-gradient(135deg,#f26a4b,#e4452f);color:#fff;font:inherit;font-weight:700;font-size:17px;cursor:pointer;margin-top:14px}
button:disabled{opacity:.6}.ok{color:#1f8a63;font-weight:700}.err{color:#d73431}</style></head><body><div class="c"><h1>🚚 في السكة</h1><p id="msg">بنحمّل...</p><button id="go" hidden>📍 حدّد موقعي</button><a id="trk" href="/#recv" style="display:none;margin-top:14px;color:#0b6a94;font-weight:700">🚚 تابع المندوب لايف</a></div>
<script>
const token=location.pathname.split('/').pop(),msg=document.getElementById('msg'),go=document.getElementById('go');
let rp='';
function gbest(ok,bad){var best=null,done=false,t=setTimeout(fin,10000),id=navigator.geolocation.watchPosition(function(p){if(!best||p.coords.accuracy<best.coords.accuracy)best=p;if(p.coords.accuracy<=20)fin()},function(e){if(best)return fin();if(done)return;done=true;clearTimeout(t);navigator.geolocation.clearWatch(id);bad(e)},{enableHighAccuracy:true,maximumAge:0,timeout:10000});function fin(){if(done)return;done=true;clearTimeout(t);navigator.geolocation.clearWatch(id);best?ok(best):bad({code:3})}}
fetch('/api/recv-info?token='+encodeURIComponent(token)).then(r=>r.json().then(j=>({ok:r.ok,j}))).then(({ok,j})=>{
 if(!ok){msg.className='err';msg.textContent=j.error||'اللينك مش شغال';return}
 rp=j.phone||'';msg.textContent='أهلًا '+(j.name||'')+'، المندوب معاه أوردر "'+j.title+'" ومحتاج يعرف مكانك. دوس الزرار واسمح بالموقع.';
 if(j.done)msg.textContent+=' (موقعك اتحدد قبل كده، تقدر تحدّده تاني لو اتغيّر)';
 go.hidden=false;
}).catch(()=>{msg.className='err';msg.textContent='مفيش اتصال بالإنترنت'});
go.onclick=()=>{
 if(!navigator.geolocation){msg.className='err';msg.textContent='المتصفح ده مش بيدعم تحديد الموقع';return}
 go.disabled=true;go.textContent='بنحدد موقعك...';
 gbest(p=>{
  fetch('/api/recv-loc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,lat:p.coords.latitude,lng:p.coords.longitude})})
  .then(r=>r.json().then(j=>({ok:r.ok,j}))).then(({ok,j})=>{
   if(ok){msg.className='ok';msg.textContent='✅ تمام! المندوب شاف موقعك وجايلك.';go.hidden=true;try{localStorage.setItem('fsekka_rphone',rp)}catch(e){}document.getElementById('trk').style.display='block'}
   else{msg.className='err';msg.textContent=j.error||'حصل خطأ';go.disabled=false;go.textContent='📍 حاول تاني'}
  }).catch(()=>{msg.className='err';msg.textContent='مفيش اتصال، جرّب تاني';go.disabled=false;go.textContent='📍 حاول تاني'});
 },e=>{msg.className='err';msg.textContent=e.code===1?'الموقع مقفول، اسمح للمتصفح يوصل لموقعك وجرّب تاني':'مش قادر أحدد موقعك، شغّل الـ GPS وجرّب تاني';go.disabled=false;go.textContent='📍 حاول تاني'});
};
</script></body></html>`;

function serveStatic(pathname, res) {
  if (pathname === '/config.js') return mapConfig(res);
  if (pathname.startsWith('/r/')) return gz(res, 200, { ...SEC, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, RECV_PAGE);
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { fail(400, 'رابط غلط'); }
  const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC + path.sep) || /(^|[\\/])\./.test(path.relative(PUBLIC, file))) fail(403, 'ممنوع');
  fs.stat(file, (e1, st) => {
    if (e1 || !st.isFile()) return send(res, 404, { error: 'مش موجود' });
    const etag = '"' + st.size + '-' + Math.round(st.mtimeMs) + '"', ext = path.extname(file);
    const hdr = { ...SEC, 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag };
    if (res.req && res.req.headers['if-none-match'] === etag) { res.writeHead(304, hdr); return res.end(); }   // مفيش تغيير: ما نبعتش الملف تاني
    fs.readFile(file, (err, data) => err ? send(res, 404, { error: 'مش موجود' }) : gz(res, 200, hdr, data, ext !== '.png'));
  });
}

// استقبال موقع من تطبيق Traccar Client (بروتوكول OsmAnd أو JSON) من غير تسجيل دخول، بمفتاح التتبّع بس
function handleTrack(req, res, url) {
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 20000) req.destroy(); });
  req.on('end', () => {
    try {
      const q = new URLSearchParams(url.search);
      let id = q.get('id') || q.get('deviceid'), lat = Number(q.get('lat')), lng = Number(q.get('lon') || q.get('lng'));
      if (raw.trim().startsWith('{')) {
        const j = JSON.parse(raw), c = (j.location && j.location.coords) || {};
        id = id || j.device_id; if (!isNum(lat)) lat = Number(c.latitude); if (!isNum(lng)) lng = Number(c.longitude);
      } else if (raw.includes('=')) {
        const bp = new URLSearchParams(raw);
        id = id || bp.get('id'); if (!isNum(lat)) lat = Number(bp.get('lat')); if (!isNum(lng)) lng = Number(bp.get('lon'));
      }
      const d = id && db.drivers.find(x => x.trackKey && x.trackKey === String(id));
      if (!d || !isNum(lat) || !isNum(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) { res.writeHead(400); return res.end('bad'); }
      setOnline(d.id, lat, lng);
      for (const o of db.orders) if (o.driverId === d.id && o.status === 'accepted') pos[o.id] = { lat, lng, t: Date.now() };
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('OK');
    } catch (e) { res.writeHead(400); res.end('bad'); }
  });
}

const flood = new Map();   // عدّاد طلبات لكل IP في الدقيقة
setInterval(() => flood.clear(), 60000);
// ===== كود تأكيد (OTP) للمستلم على واتساب: بيشتغل بس لو WHATSAPP_TOKEN و WHATSAPP_PHONE_ID و WHATSAPP_OTP_TEMPLATE موجودين =====
const otpOn = () => false;   // كود التأكيد متلغي
const otps = new Map();
const otpSig = (phone, exp) => crypto.createHmac('sha256', db.otpSecret || (db.otpSecret = (touch(), crypto.randomBytes(32).toString('hex')))).update(phone + '.' + exp).digest('hex');
function recvOk(req, phone) {
  if (!otpOn()) return true;
  const want = 'rv' + phone + '=';
  const v = String(req.headers.cookie || '').split(/;\s*/).find(x => x.startsWith(want));
  if (!v) return false;
  const [exp, sig] = v.slice(want.length).split('.');
  const good = otpSig(phone, exp);
  return Number(exp) > Date.now() && !!sig && sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function sendOtp(phone, code) {
  const text = [{ type: 'text', text: code }];
  const body = JSON.stringify({ messaging_product: 'whatsapp', to: '20' + phone.replace(/^0/, ''), type: 'template',
    template: { name: process.env.WHATSAPP_OTP_TEMPLATE, language: { code: process.env.WHATSAPP_LANG || 'ar' },
      components: [{ type: 'body', parameters: text }, { type: 'button', sub_type: 'url', index: '0', parameters: text }] } });
  const r = https.request({ hostname: 'graph.facebook.com', path: '/v21.0/' + encodeURIComponent(process.env.WHATSAPP_PHONE_ID) + '/messages', method: 'POST', timeout: 10000,
    headers: { Authorization: 'Bearer ' + process.env.WHATSAPP_TOKEN, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
    let raw = ''; res.on('data', d => raw += d); res.on('end', () => { if (res.statusCode >= 300) console.error('OTP:', res.statusCode, raw.slice(0, 300)); });
  });
  r.on('timeout', () => r.destroy(new Error('timeout')));
  r.on('error', e => console.error('OTP:', e.message));
  r.end(body);
}

async function app(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (String(req.headers['x-forwarded-proto'] || '') === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    { const ip = clientIp(req), n = (flood.get(ip) || 0) + 1; flood.set(ip, n); if (n > 1500) fail(429, 'طلبات كتير، استنى شوية'); }
    { const rp = url.searchParams.get('rphone'); if (rp && !recvOk(req, rp)) url.searchParams.delete('rphone'); }
    { const sp = url.searchParams.get('phone'); if (sp && !recvOk(req, sp)) url.searchParams.delete('phone'); }   // بيانات المرسل محمية بنفس الكود
    if (url.pathname === '/api/track' && (req.method === 'GET' || req.method === 'POST')) return handleTrack(req, res, url);
    if (url.pathname === '/api/route' && req.method === 'GET') return handleRoute(req, res, url);
    if (url.pathname.startsWith('/api/img/') && req.method === 'GET') return handleImg(req, res, url);
    if (url.pathname === '/api/geocode' && req.method === 'GET') return handleGeocode(req, res, url);
    if (url.pathname.startsWith('/api/')) {
      const handler = routes[req.method + ' ' + url.pathname] || fail(404, 'مش موجود');
      const body = req.method === 'POST' ? await readBody(req) : {};
      const p = url.pathname;
      const asRecv = /^\/api\/(recv\/|choose$|paid$)/.test(p) || (p === '/api/chat' && body.role !== 'driver')
        || (p === '/api/push/subscribe' && body.role !== 'driver' && db.orders.some(o => o.recipientPhone === body.phone || o.clientPhone === body.phone));
      if (asRecv && !recvOk(req, String(body.phone || ''))) fail(401, 'أكّد رقمك بكود الواتساب الأول');
      const sPhone = String(p === '/api/order' ? body.clientPhone : p === '/api/cancel' ? body.phone : '');
      if (sPhone && db.orders.some(o => o.clientPhone === sPhone) && !recvOk(req, sPhone)) fail(401, 'أكّد رقمك بكود الواتساب الأول');
      return send(res, 200, handler(body, url.searchParams, req));
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'خطأ في السيرفر' });
  }
}

// ===== واتساب تلقائي للمستلم (WhatsApp Cloud API): بيشتغل بس لو متغيرات البيئة موجودة =====
// WHATSAPP_TOKEN + WHATSAPP_PHONE_ID + WHATSAPP_TEMPLATE (اسم قالب معتمد من Meta، فيه 3 متغيرات: الاسم، الأوردر، اللينك) + WHATSAPP_LANG (افتراضي ar)
function sendWA(o, origin) {
  const tok = process.env.WHATSAPP_TOKEN, pid = process.env.WHATSAPP_PHONE_ID, tpl = process.env.WHATSAPP_TEMPLATE;
  if (!tok || !pid || !tpl) return;   // مش مفعّل: العميل بيبعت بزرار واتساب من الأوردر
  const link = String(process.env.APP_URL || origin).replace(/\/+$/, '') + '/#recv';
  const body = JSON.stringify({
    messaging_product: 'whatsapp', to: '20' + String(o.recipientPhone).replace(/^0/, ''), type: 'template',
    template: { name: tpl, language: { code: process.env.WHATSAPP_LANG || 'ar' }, components: [{ type: 'body', parameters: [o.recipientName || 'عميلنا', o.title, link].map(t => ({ type: 'text', text: String(t).replace(/\s+/g, ' ').slice(0, 200) })) }] }
  });
  const done = ok => { o.waStatus = ok ? 'sent' : 'failed'; o.waAt = Date.now(); touch(); };
  try {
    const r = https.request({ hostname: 'graph.facebook.com', path: '/v21.0/' + encodeURIComponent(pid) + '/messages', method: 'POST', timeout: 10000,
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let raw = ''; res.on('data', c => raw += c); res.on('end', () => { if (res.statusCode >= 300) console.error('WhatsApp:', res.statusCode, raw.slice(0, 300)); done(res.statusCode < 300); });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', e => { console.error('WhatsApp:', e.message); done(false); });
    r.end(body);
  } catch (e) { console.error('WhatsApp:', e.message); done(false); }
}

// ===== تنضيف تلقائي =====
// 1) أوردر العميل اللي محدش استلمه (لسه "متاح للمناديب") بعد يوم: بيتمسح والعميل بيتبلّغ
// 2) أوردرات المندوب اللي اتسلّمت واتحاسب عليها: بتتمسح بعد يومين من التسليم
// 3) صور الأوردرات المسلّمة بتتشال بعد يومين، لكن الأوردر اللي لسه متحاسبش عليه بيفضل عشان حق المندوب مايضيعش
// ===== مسح البيانات كل يوم أربع (الساعة 12 بالليل بتوقيت القاهرة) =====
function lastWednesday() {
  const d = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date()) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 4) % 7);
  return d.toISOString().slice(0, 10);
}
function weeklyWipe() {
  const key = lastWednesday();
  if (db.lastWipe === key) return;
  if (db.lastWipe) {   // أول تشغيل بعد التحديث: مفيش مسح
    // الأوردرات الشغالة ومستحقات المناديب اللي لسه ماتدفعتش بتفضل
    db.orders = db.orders.filter(o => {
      const keep = ['pending', 'accepted', 'handed'].includes(o.status) || (o.status === 'delivered' && o.clientPaid && !o.paid);
      if (!keep) dropO(o);
      return keep;
    });
    for (const id of Object.keys(db.chats || {})) if (!db.orders.some(o => o.id === id)) delete db.chats[id];
    db.feedback = []; db.reports = [];
  }
  db.lastWipe = key; touch();
}
setInterval(weeklyWipe, 60000);
setImmediate(weeklyWipe);

const DAY = 86400000;
function cleanup() {
  const now = Date.now(), gone = [], before = db.orders.length;
  db.orders = db.orders.filter(o => {
    if (o.status === 'new' && now - o.createdAt > DAY) { gone.push(o); dropO(o); return false; }
    if (o.status === 'pending' && now - (o.chosenAt || o.createdAt) > 2 * DAY) { dropO(o); return false; }   // تحويل ما اتعملش: نخفّف الداتا
    return true;
  });
  // تنضيف الذاكرة عشان السيرفر ما يتقلش مع الوقت
  for (const k of Object.keys(hits)) { hits[k] = hits[k].filter(t => now - t < 3600000); if (!hits[k].length) delete hits[k]; }
  for (const k of Object.keys(fails)) if (fails[k].until < now && !fails[k].n) delete fails[k];
  for (const k of Object.keys(online)) if (now - online[k].t > 3600000) delete online[k];
  for (const k of Object.keys(watching)) if (now - watching[k] > 600000) delete watching[k];
  for (const k of Object.keys(pos)) if (!db.orders.some(o => o.id === k && o.status === 'accepted')) delete pos[k];
  let photos = 0;
  for (const o of db.orders) if (o.status === 'delivered' && now - (o.deliveredAt || o.createdAt) > 2 * DAY && (o.proofPhoto || o.payProof)) { dropO(o); delete o.proofPhoto; delete o.payProof; photos++; }
  for (const o of gone) pushTo('client', o.clientPhone, { title: 'الأوردر اتلغى', body: '«' + o.title + '» اتلغى لأن مفيش مندوب استلمه خلال يوم. تقدر تنشره تاني.', tag: 'exp-' + o.id });
  if (db.orders.length !== before || photos) { gcache.clear(); touch(); }
}
cleanup();
setInterval(cleanup, 10 * 60000);

const tlsFiles = [path.join(CERT_DIR, 'key.pem'), path.join(CERT_DIR, 'cert.pem')];
const hasTls = tlsFiles.every(f => fs.existsSync(f));

const harden = s => {
  s.keepAliveTimeout = 65000; s.headersTimeout = 66000; s.requestTimeout = 120000;
  s.on('error', e => console.error('server error:', e.message));
  s.on('clientError', (e, sock) => { try { sock.destroy(); } catch (x) { } });
  return s;
};
if (hasTls) {
  // HTTPS مباشر بشهادتك + تحويل أي طلب HTTP لـ HTTPS
  harden(https.createServer({ key: fs.readFileSync(tlsFiles[0]), cert: fs.readFileSync(tlsFiles[1]) }, (req, res) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    app(req, res).catch(e => console.error(e));
  })).listen(HTTPS_PORT, '0.0.0.0', () => console.log('HTTPS شغّال على https://localhost:' + HTTPS_PORT));
  harden(http.createServer((req, res) => {
    const host = String(req.headers.host || 'localhost').replace(/:\d+$/, '');
    res.writeHead(301, { Location: 'https://' + host + ':' + HTTPS_PORT + req.url });
    res.end();
  })).listen(PORT, '0.0.0.0', () => console.log('HTTP على ' + PORT + ' بيحوّل لـ HTTPS'));
} else {
  harden(http.createServer((req, res) => { app(req, res).catch(e => console.error(e)); })).listen(PORT, '0.0.0.0', () => console.log('في السكة شغّال على http://localhost:' + PORT + ' (من غير HTTPS: شغّل start-https.bat)'));
}

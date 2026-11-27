// سيرفر "في السكة" - من غير أي مكتبات. التشغيل: node server.js
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;           // مكان حفظ البيانات
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';      // اختياري: يقفل صفحة الحسابات
const FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 12 * 1024 * 1024, MAX_IMG = 2 * 1024 * 1024;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, 'certs');   // key.pem + cert.pem
const BOUNDS = { south: 31.17, north: 31.34, west: 32.20, east: 32.40 };

// أول تشغيل على استضافة: لو فيه data.json جنب السيرفر وما فيش واحد في مكان الحفظ، ننسخه
try {
  const seed = path.join(__dirname, 'data.json');
  if (DATA_DIR !== __dirname && !fs.existsSync(FILE) && fs.existsSync(seed)) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.copyFileSync(seed, FILE); }
} catch (e) { console.error('نسخ البيانات فشل:', e.message); }
let db = { v: 1, orders: [], drivers: [], feedback: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { /* أول تشغيل */ }
db.feedback = db.feedback || [];
const pos = {};
const hits = {}, fails = {};                                               // مواقع المناديب اللحظية
let timer;

function flush() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('فشل الحفظ:', e.message); }
}
function touch() { db.v++; clearTimeout(timer); timer = setTimeout(flush, 400); }
['SIGINT', 'SIGTERM'].forEach(s => process.on(s, () => { flush(); process.exit(0); }));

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
const pub = d => ({ id: d.id, name: d.name, phone: d.phone, verified: true });
const findOrder = id => db.orders.find(o => o.id === id) || fail(404, 'الأوردر مش موجود');
const findDriver = id => db.drivers.find(d => d.id === id) || fail(403, 'حساب المندوب مش موجود');
function authDriver(b) {
  const d = findDriver(b.driverId);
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
const needAdmin = req => { if (ADMIN_PASSWORD && req.headers['x-admin'] !== ADMIN_PASSWORD) fail(401, 'كلمة السر غلط'); };

// كل واحد بياخد اللي يخصه بس: العميل أوردراته + بيانات المندوب أثناء التوصيل فقط
const online = {};   // مواقع المناديب الشغالين دلوقتي
const distKm = (a, b) => { const r = Math.PI / 180, dl = (b.lat - a.lat) * r, dg = (b.lng - a.lng) * r, x = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dg / 2) ** 2; return 6371 * 2 * Math.asin(Math.sqrt(x)); };
const isLive = p => p && Date.now() - p.t < 120000;
const nearbyCount = o => Object.values(online).filter(p => isLive(p) && distKm(p, o) <= 5).length;
// العميل بيشوف عروض المناديب بأسمائهم وأسعارهم وبعدهم
const withOffers = o => ({ ...o, offers: (o.offers || []).map(x => { const d = db.drivers.find(y => y.id === x.driverId), p = online[x.driverId]; return { driverId: x.driverId, name: d ? d.name : '', price: x.price, km: isLive(p) ? distKm(p, o) : null }; }) });
// المندوب مايشوفش العنوان بالظبط ولا عروض غيره غير بعد "تم استلام الأوردر"
const forDriver = (o, did) => {
  const base = { ...o, offers: (o.offers || []).filter(x => did && x.driverId === did) };
  return o.picked ? base : { ...base, recipientName: '', recipientPhone: '', lat: Math.round(o.lat * 100) / 100, lng: Math.round(o.lng * 100) / 100, address: o.area + ' (العنوان بيظهر بعد ما تستلم الأوردر)' };
};

function state(q) {
  const phone = q.get('phone') || '', since = Number(q.get('since'));
  const dr = db.drivers.find(d => d.id === q.get('driver'));
  const did = dr && (dr.tokens || []).includes(q.get('token')) ? dr.id : '';
  const list = [], need = new Set(), near = {};
  for (const o of db.orders) {
    if (phone && o.clientPhone === phone) {
      list.push(withOffers(o));
      if (o.status === 'accepted') need.add(o.driverId);
      if (o.status === 'new') near[o.id] = nearbyCount(o);
    }
    else if (did && o.driverId === did) list.push(forDriver(o, did));
    else if (o.status === 'new') { const { clientPhone, ...rest } = forDriver(o, did); list.push(rest); }
  }
  const p = {};
  for (const o of list) if (o.status === 'accepted' && pos[o.id]) p[o.id] = pos[o.id];
  if (since === db.v) return { v: db.v, same: true, pos: p, nearby: near };
  const drivers = db.drivers.filter(d => need.has(d.id) || d.id === did)
    .map(d => need.has(d.id) ? { ...pub(d), selfie: d.selfie, idFront: d.idFront, idBack: d.idBack } : pub(d));
  return { v: db.v, orders: list, drivers, pos: p, nearby: near };
}

const routes = {
  'GET /api/state': (b, q) => state(q),

  'POST /api/order': b => {
    const phone = str(b.clientPhone, 11), fee = b.deliveryFee, bonus = b.bonus || 0;
    if (str(b.clientName, 60).length < 2 || !isPhone(phone) || !str(b.title, 80) || str(b.address, 200).length < 5) fail(400, 'بيانات الأوردر ناقصة');
    if (!isNum(b.lat) || !isNum(b.lng) || b.lat < BOUNDS.south || b.lat > BOUNDS.north || b.lng < BOUNDS.west || b.lng > BOUNDS.east) fail(400, 'المكان برّه بورسعيد وبورفؤاد');
    if (!isNum(fee) || fee <= 0 || fee > 5000 || !isNum(bonus) || bonus < 0 || bonus > 5000) fail(400, 'السعر مش صحيح');
    const rName = str(b.recipientName, 60), rPhone = str(b.recipientPhone, 11);
    if ((rName || rPhone) && (rName.length < 2 || !isPhone(rPhone))) fail(400, 'بيانات المستلم مش صحيحة');
    const order = {
      id: newId('o'), createdAt: Date.now(), clientName: str(b.clientName, 60), clientPhone: phone,
      title: str(b.title, 80), area: b.area === 'بورفؤاد' ? 'بورفؤاد' : 'بورسعيد', address: str(b.address, 200),
      lat: b.lat, lng: b.lng, deliveryFee: fee, bonus, recipientName: rName, recipientPhone: rPhone, details: str(b.details, 500), status: 'new', driverId: null
    };
    db.orders.unshift(order); touch();
    return { order };
  },

  'POST /api/cancel': b => {
    const o = findOrder(b.id);
    if (o.clientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'new' && o.status !== 'pending') fail(409, 'المندوب قبل الأوردر بالفعل');
    db.orders = db.orders.filter(x => x.id !== o.id); touch();
    return { ok: true };
  },

  'POST /api/register': b => {
    const name = str(b.name, 60), phone = str(b.phone, 11);
    if (name.split(/\s+/).length < 2 || !isPhone(phone)) fail(400, 'الاسم أو الرقم مش صحيح');
    if (![b.idFront, b.idBack, b.selfie].every(isImg)) fail(400, 'الصور ناقصة أو كبيرة');
    if (!/^\d{4}$/.test(String(b.pin))) fail(400, 'الرقم السري لازم يكون 4 أرقام');
    if (db.drivers.some(d => d.phone === phone)) fail(409, 'الرقم ده متسجل قبل كده، ادخل من "عندي حساب موثّق"');
    const salt = crypto.randomBytes(8).toString('hex');
    const d = { id: newId('d'), name, phone, salt, pinHash: hashPin(String(b.pin), salt), tokens: [], idFront: b.idFront, idBack: b.idBack, selfie: b.selfie, verified: true, createdAt: Date.now(), payouts: [] };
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
    const token = newToken(d); touch();
    return { driver: pub(d), token };
  },

  // المندوب بيقدّم عرض سعر (بدل القبول المباشر)
  'POST /api/offer': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.status !== 'new') fail(409, 'الأوردر ده اتاخد أو اتلغى');
    if (!isNum(b.price) || b.price <= 0 || b.price > 5000) fail(400, 'السعر مش صحيح');
    o.offers = (o.offers || []).filter(x => x.driverId !== d.id);
    o.offers.push({ driverId: d.id, price: b.price, at: Date.now() });
    if (isNum(b.lat) && isNum(b.lng)) online[d.id] = { lat: b.lat, lng: b.lng, t: Date.now() };
    touch();
    return { ok: true };
  },

  // العميل بيختار مندوب، والسعر بيبقى سعر عرضه، وبعدها يحوّل
  'POST /api/choose': b => {
    const o = findOrder(b.id);
    if (o.clientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'new') fail(409, 'الأوردر مش متاح للاختيار');
    const of = (o.offers || []).find(x => x.driverId === b.driverId) || fail(404, 'العرض ده مش موجود');
    findDriver(of.driverId);
    o.driverId = of.driverId; o.deliveryFee = of.price; o.status = 'pending'; o.offers = []; o.chosenAt = Date.now();
    touch();
    return { ok: true };
  },

  // تم استلام الأوردر: ساعتها بس موقع العميل بالظبط بيظهر للمندوب
  'POST /api/pickup': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.driverId !== d.id || o.status !== 'accepted') fail(403, 'مش أوردرك');
    o.picked = true; o.pickedAt = Date.now(); touch();
    return { ok: true };
  },

  'POST /api/pos': b => {
    const d = authDriver(b);
    if (!isNum(b.lat) || !isNum(b.lng)) fail(400, 'موقع غلط');
    online[d.id] = { lat: b.lat, lng: b.lng, t: Date.now() };
    for (const o of db.orders) if (o.driverId === d.id && o.status === 'accepted') pos[o.id] = { lat: b.lat, lng: b.lng, t: Date.now() };
    return { ok: true };
  },

  'POST /api/proof': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.driverId !== d.id || o.status !== 'accepted') fail(403, 'مش أوردرك');
    if (!o.picked) fail(400, 'اضغط تم استلام الأوردر الأول');
    if (!isImg(b.photo)) fail(400, 'الصورة مش صالحة، صوّرها تاني');
    o.proofPhoto = b.photo; o.proofAt = Date.now(); touch();
    return { ok: true };
  },

  'POST /api/deliver': b => {
    const d = authDriver(b), o = findOrder(b.id);
    if (o.driverId !== d.id || o.status !== 'accepted') fail(403, 'مش أوردرك');
    if (!o.proofPhoto) fail(400, 'صوّر الأوردر وهو مقفول الأول');
    o.status = 'delivered'; o.deliveredAt = Date.now(); delete pos[o.id]; touch();
    return { ok: true };
  },

  'POST /api/payreq': b => {
    const d = authDriver(b), now = Date.now();
    for (const o of db.orders) if (o.driverId === d.id && o.status === 'delivered' && !o.paid && !o.payReq) { o.payReq = true; o.payReqAt = now; }
    touch();
    return { ok: true };
  },

  'POST /api/feedback': (b, q, req) => {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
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

  'GET /api/admin': (b, q, req) => {
    needAdmin(req);
    return {
      orders: db.orders.filter(o => o.status === 'delivered').map(({ proofPhoto, ...rest }) => rest),
      pending: db.orders.filter(o => o.status === 'pending'),
      drivers: db.drivers.map(pub),
      feedback: db.feedback
    };
  },

  'POST /api/admin/pay': (b, q, req) => {
    needAdmin(req);
    const d = findDriver(b.driverId), now = Date.now();
    const list = db.orders.filter(o => o.driverId === d.id && o.status === 'delivered' && !o.paid);
    const amount = list.reduce((s, o) => s + o.deliveryFee + (o.bonus || 0), 0);
    if (!amount) fail(409, 'مفيش مستحقات');
    list.forEach(o => { o.paid = true; o.paidAt = now; });
    d.payouts.push({ amount, at: now }); touch();
    return { ok: true, amount };
  },

  'POST /api/paid': b => {
    const o = findOrder(b.id);
    if (o.clientPhone !== b.phone) fail(403, 'مش أوردرك');
    if (o.status !== 'pending') fail(409, 'الأوردر ده اتأكد قبل كده');
    if (!isImg(b.photo)) fail(400, 'صورة التحويل مش صالحة، ارفع سكرين شوت JPG أو PNG');
    o.payProof = b.photo; o.payProofAt = Date.now(); delete o.rejected; touch();
    return { ok: true };
  },

  'POST /api/admin/approve': (b, q, req) => {
    needAdmin(req);
    const o = findOrder(b.id);
    if (o.status !== 'pending') fail(409, 'الأوردر مش في انتظار تأكيد');
    o.status = 'accepted'; o.clientPaid = true; o.acceptedAt = Date.now(); touch();
    return { ok: true };
  },

  'POST /api/admin/reject': (b, q, req) => {
    needAdmin(req);
    const o = findOrder(b.id);
    if (o.status !== 'pending') fail(409, 'الأوردر مش في انتظار تأكيد');
    delete o.payProof; o.rejected = true; touch();
    return { ok: true };
  },

  'POST /api/admin/clientpaid': (b, q, req) => {
    needAdmin(req);
    findOrder(b.id).clientPaid = !!b.value; touch();
    return { ok: true };
  }
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };

const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };
function send(res, status, obj) {
  res.writeHead(status, { ...SEC, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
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

// إعدادات الخرائط من متغيرات البيئة (TILE_URL, SAT_URL, TILE_ATTR) من غير ما نعدّل الصفحة
function mapConfig(res) {
  const cfg = { street: process.env.TILE_URL || '', sat: process.env.SAT_URL || '', attr: process.env.TILE_ATTR || '' };
  res.writeHead(200, { ...SEC, 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end('window.MAPCFG=' + JSON.stringify(cfg) + ';');
}

function serveStatic(pathname, res) {
  if (pathname === '/config.js') return mapConfig(res);
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { fail(400, 'رابط غلط'); }
  const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC)) fail(403, 'ممنوع');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'مش موجود' });
    res.writeHead(200, { ...SEC, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

async function app(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const handler = routes[req.method + ' ' + url.pathname] || fail(404, 'مش موجود');
      const body = req.method === 'POST' ? await readBody(req) : {};
      return send(res, 200, handler(body, url.searchParams, req));
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'خطأ في السيرفر' });
  }
}

const tlsFiles = [path.join(CERT_DIR, 'key.pem'), path.join(CERT_DIR, 'cert.pem')];
const hasTls = tlsFiles.every(f => fs.existsSync(f));

if (hasTls) {
  // HTTPS مباشر بشهادتك + تحويل أي طلب HTTP لـ HTTPS
  https.createServer({ key: fs.readFileSync(tlsFiles[0]), cert: fs.readFileSync(tlsFiles[1]) }, (req, res) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    app(req, res);
  }).listen(HTTPS_PORT, '0.0.0.0', () => console.log('HTTPS شغّال على https://localhost:' + HTTPS_PORT));
  http.createServer((req, res) => {
    const host = String(req.headers.host || 'localhost').replace(/:\d+$/, '');
    res.writeHead(301, { Location: 'https://' + host + ':' + HTTPS_PORT + req.url });
    res.end();
  }).listen(PORT, '0.0.0.0', () => console.log('HTTP على ' + PORT + ' بيحوّل لـ HTTPS'));
} else {
  http.createServer(app).listen(PORT, '0.0.0.0', () => console.log('في السكة شغّال على http://localhost:' + PORT + ' (من غير HTTPS: شغّل start-https.bat)'));
}

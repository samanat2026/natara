// Servidor de Natara en Cloudflare: sirve la app (carpeta docs/) y los pagos con Wompi.
//
// Rutas:
//   GET  /api/wompi/config   → si Wompi está encendido y si es de pruebas (sin datos secretos)
//   POST /api/wompi/iniciar  → crea el pedido de pago con el precio calculado AQUÍ y devuelve el enlace de Wompi
//   POST /api/wompi/evento   → aviso de Wompi (webhook). Se valida la firma y, si el pago quedó aprobado, se activa solo
//   GET  /api/wompi/estado   → al volver de Wompi: consulta la transacción y la procesa si el aviso no ha llegado
//   POST /api/prueba/iniciar → prueba gratis de 7 días: crea el negocio y el usuario al instante, sin pagar
//   (cron diario)            → revisa las pruebas: avisa por correo y borra los datos 3 días después si no pagaron
//
// Secretos (Cloudflare → natara-app → Settings → Variables and Secrets):
//   WOMPI_PUBLIC_KEY   llave pública (pub_test_… para pruebas, pub_prod_… para cobrar de verdad)
//   WOMPI_INTEGRITY    secreto de integridad
//   WOMPI_EVENTS       secreto de eventos
//   FB_SA              JSON completo de la cuenta de servicio de Firebase (la misma de GitHub)
// Sin esos cuatro, Wompi queda apagado y la app solo muestra Bre-B.
// La prueba gratis solo necesita FB_SA. Para los correos de aviso y el borrado automático:
//   EMAILJS_PRIVATE    llave privada de EmailJS (Account → API keys), con "Allow EmailJS API for non-browser applications"
//   EMAILJS_AVISO      id de la plantilla de avisos (To Email: {{to_email}}, Subject: {{subject}}, Content: {{message}})
// Sin esos dos no sale ningún aviso y, por lo tanto, NUNCA se borra nada (primero tiene que llegar el aviso).
import CAT from './catalogo.json';

const PROJECT = 'natara-96555';
const API_KEY = 'AIzaSyDKv_qgOpQXSRElNl41tbGctHzf1_Qq9Hk'; // llave web pública de Firebase (la misma de la app)
const SITE = 'https://natara.com.co/';
const DAY = 86400000, TZ = -5 * 3600000; // Colombia, UTC-5 todo el año
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        if (url.pathname === '/api/wompi/config' && req.method === 'GET') return json(cfgPublic(env));
        if (url.pathname === '/api/wompi/iniciar' && req.method === 'POST') return await iniciar(req, env);
        if (url.pathname === '/api/wompi/evento' && req.method === 'POST') return await evento(req, env);
        if (url.pathname === '/api/wompi/estado' && req.method === 'GET') return await estado(url, req, env);
        if (url.pathname === '/api/prueba/iniciar' && req.method === 'POST') return await prueba(req, env);
        return json({ error: 'No existe' }, 404);
      } catch (e) {
        if (e instanceof Fail) return json({ error: e.message }, e.status);
        console.error('api', e && e.stack || e);
        return json({ error: 'Algo salió mal. Intenta de nuevo en un momento.' }, 500);
      }
    }
    return env.ASSETS.fetch(req);
  },
  // Cron diario (wrangler.jsonc → triggers): avisos y borrado de pruebas gratis vencidas
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(barrido(env).then(r => console.log('barrido', JSON.stringify(r))).catch(e => console.error('barrido', e && e.stack || e)));
  }
};

class Fail extends Error { constructor(msg, status = 400) { super(msg); this.status = status } }
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const on = env => !!(env.WOMPI_PUBLIC_KEY && env.WOMPI_INTEGRITY && env.WOMPI_EVENTS && env.FB_SA);
const isTest = env => String(env.WOMPI_PUBLIC_KEY || '').startsWith('pub_test_');
const wompiApi = env => isTest(env) ? 'https://sandbox.wompi.co/v1' : 'https://production.wompi.co/v1';
function cfgPublic(env) { return { on: on(env), test: on(env) && isTest(env) } }

/* ---------------- utilidades ---------------- */
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const rand = (n = 12) => { const a = 'abcdefghijkmnpqrstuvwxyz23456789'; const b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => a[x % a.length]).join('') };
function eq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0 }
const sod = ms => { const d = new Date(ms + TZ); d.setUTCHours(0, 0, 0, 0); return d.getTime() - TZ };
function addMonths(ms, n) { const d = new Date(ms + TZ); d.setUTCMonth(d.getUTCMonth() + n); return d.getTime() - TZ }
const money = n => '$' + Math.round(n).toLocaleString('es-CO').replace(/,/g, '.');
const fdate = ms => new Date(ms + TZ).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const genTemp = () => 'Nat-' + rand(4).toUpperCase() + '-' + rand(4);
const str = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';

/* ---------------- catálogo y precios (los mismos de la app) ---------------- */
const MODS = CAT.mods, PLANS = CAT.plans;
const modById = id => MODS.find(m => m.id === id);
const planById = id => PLANS.find(p => p.id === id);
// Cambios de precio programados por Samanat en la consola (config/global.priceChanges)
function priceAt(cfg, kind, id, at = Date.now()) {
  let v = kind === 'plan' ? planById(id)?.price : kind === 'mod' ? modById(id)?.price : CAT.setup;
  (cfg.priceChanges || []).filter(c => c.kind === kind && c.id === id && c.from <= at).sort((a, b) => a.from - b.from).forEach(c => v = c.price);
  return v;
}
function fee(cfg, t) { const p = planById(t.plan) || PLANS[0]; const extra = (t.mods || []).filter(m => !p.mods.includes(m)); return priceAt(cfg, 'plan', p.id) + extra.reduce((s, m) => s + (priceAt(cfg, 'mod', m) || 0), 0) }

/* ---------------- Firestore con la cuenta de servicio ---------------- */
const tokenCache = {};
async function gToken(env, scope = 'https://www.googleapis.com/auth/datastore') {
  const c = tokenCache[scope]; if (c && c.exp > Date.now() + 60000) return c.tok;
  const sa = JSON.parse(env.FB_SA);
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => btoa(typeof o === 'string' ? o : JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const body = b64({ iss: sa.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + body));
  const jwt = head + '.' + body + '.' + btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt });
  const j = await r.json(); if (!j.access_token) throw new Error('token ' + JSON.stringify(j).slice(0, 200));
  tokenCache[scope] = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}
function toV(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toV) } };
  return { mapValue: { fields: toF(v) } };
}
const toF = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, toV(v)]));
function fromV(v) {
  if ('nullValue' in v) return null; if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue); if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue; if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromV);
  if ('mapValue' in v) return fromF(v.mapValue.fields || {});
  return null;
}
const fromF = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, fromV(v)]));
async function fsGet(env, path) {
  const r = await fetch(`${FS}/${path}`, { headers: { authorization: 'Bearer ' + await gToken(env) } });
  if (r.status === 404) return null; if (!r.ok) throw new Error('get ' + path + ' ' + r.status);
  const d = await r.json(); return { data: fromF(d.fields), updateTime: d.updateTime };
}
async function fsQuery(env, coll, field, value, limit = 1) { return (await fsQueryDocs(env, coll, field, value, limit)).map(d => d.data) }
// Igual, pero con la ruta y la versión de cada documento (para editarlo o borrarlo)
async function fsQueryDocs(env, coll, field, value, limit = 1) {
  const r = await fetch(`${FS}:runQuery`, { method: 'POST', headers: { authorization: 'Bearer ' + await gToken(env), 'content-type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: coll }], where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: toV(value) } }, limit } }) });
  if (!r.ok) throw new Error('query ' + r.status);
  return (await r.json()).filter(x => x.document).map(x => ({ path: x.document.name.split('/documents/')[1], data: fromF(x.document.fields), updateTime: x.document.updateTime }));
}
// Escrituras atómicas: todo o nada. pre = {path: updateTime} exige que el documento no haya cambiado.
const docName = p => `projects/${PROJECT}/databases/(default)/documents/${p}`;
async function fsCommit(env, writes) {
  const r = await fetch(`${FS}:commit`, { method: 'POST', headers: { authorization: 'Bearer ' + await gToken(env), 'content-type': 'application/json' }, body: JSON.stringify({ writes }) });
  if (r.status === 409 || r.status === 400 && (await r.clone().text()).includes('FAILED_PRECONDITION')) return false;
  if (!r.ok) throw new Error('commit ' + r.status + ' ' + (await r.text()).slice(0, 300));
  return true;
}
const wSet = (path, data, exists) => ({ update: { name: docName(path), fields: toF(data) }, ...(exists === false ? { currentDocument: { exists: false } } : {}) });
const wMerge = (path, data, updateTime) => ({ update: { name: docName(path), fields: toF(data) }, updateMask: { fieldPaths: Object.keys(data).map(k => '`' + k + '`') }, ...(updateTime ? { currentDocument: { updateTime } } : {}) });

/* ---------------- Firebase Auth ---------------- */
async function uidFromIdToken(idToken) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${API_KEY}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken }) });
  if (!r.ok) throw new Fail('Tu sesión venció. Vuelve a entrar e intenta de nuevo.', 401);
  const j = await r.json(); return j.users && j.users[0] && j.users[0].localId;
}
async function authDelete(env, uids) {
  if (!uids.length) return;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:batchDelete`, { method: 'POST', headers: { authorization: 'Bearer ' + await gToken(env, 'https://www.googleapis.com/auth/cloud-platform'), 'content-type': 'application/json' }, body: JSON.stringify({ localIds: uids, force: true }) });
  if (!r.ok) throw new Error('authDelete ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
async function signUp(email, password) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password, returnSecureToken: false }) });
  const j = await r.json(); if (r.ok) return j.localId;
  if (String(j.error && j.error.message).startsWith('EMAIL_EXISTS')) return null;
  throw new Error('signUp ' + JSON.stringify(j).slice(0, 200));
}

/* ---------------- 1. iniciar el pago ---------------- */
async function iniciar(req, env) {
  if (!on(env)) throw new Fail('El pago con Wompi todavía no está disponible. Usa la llave Bre-B.', 503);
  let b; try { b = await req.json() } catch { throw new Fail('Datos inválidos') }
  const cfg = (await fsGet(env, 'config/global'))?.data || {};
  const now = Date.now(), id = 'wom_' + rand(14), ref = 'NTR-' + id.slice(4).toUpperCase();
  const months = b.months === 12 ? 12 : 1, factor = months === 12 ? CAT.annual : 1;
  let order, email = '', name = '', back = SITE;
  if (b.kind === 'renovacion' || b.kind === 'modulo') {
    const uid = await uidFromIdToken(str(b.idToken, 4000));
    const u = uid && (await fsGet(env, 'users/' + uid))?.data;
    if (!u || u.role !== 'dueno' || u.active === false || !u.tid) throw new Fail('Solo el dueño del negocio puede pagar.', 403);
    const t = (await fsGet(env, 'tenants/' + u.tid))?.data; if (!t) throw new Fail('No encontramos tu negocio.', 404);
    email = u.email || ''; name = u.name || '';
    const base = { id, tid: t.id, business: t.name, plan: t.plan, status: 'wompi', at: now, ref, pay: 'wompi', wst: 'iniciado', by: uid };
    if (b.kind === 'renovacion') order = { ...base, type: 'renovacion', months, amount: fee(cfg, t) * factor };
    else {
      const mod = str(b.mod, 40);
      if (mod === 'implementacion') { if (t.setupPaid) throw new Fail('Ya pagaste la implementación.'); order = { ...base, type: 'modulo', mod, months: 1, amount: priceAt(cfg, 'setup', 'implementacion') } }
      else { if (!modById(mod)) throw new Fail('Ese módulo no existe.'); if ((t.mods || []).includes(mod)) throw new Fail('Ya tienes ese módulo.'); order = { ...base, type: 'modulo', mod, months: 1, amount: priceAt(cfg, 'mod', mod) } }
    }
  } else if (b.kind === 'nuevo') {
    const p = planById(b.plan); if (!p) throw new Fail('Elige un plan.');
    email = str(b.email, 120).toLowerCase(); name = str(b.owner, 120);
    const business = str(b.business, 120), phone = str(b.phone, 30).replace(/[^\d+ ]/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw new Fail('Revisa el correo.');
    if (!business || !name || phone.replace(/\D/g, '').length < 7) throw new Fail('Completa el nombre del negocio, tu nombre y tu celular.');
    const extra = [...new Set((Array.isArray(b.mods) ? b.mods : []).map(m => str(m, 40)))].filter(m => modById(m) && !p.mods.includes(m));
    if ((await fsQuery(env, 'users', 'email', email)).some(u => u.active !== false && !u.archived)) throw new Fail('Ese correo ya tiene una cuenta en Natara. Usa otro correo o entra con el tuyo.', 409);
    const setup = !!b.setup;
    const monthly = priceAt(cfg, 'plan', p.id) + extra.reduce((s, m) => s + priceAt(cfg, 'mod', m), 0);
    order = { id, type: 'nuevo', status: 'wompi', at: now, ref, pay: 'wompi', wst: 'iniciado', plan: p.id, mods: extra, months, setup, amount: monthly * factor + (setup ? priceAt(cfg, 'setup', 'implementacion') : 0),
      business, btype: str(b.btype, 60) || 'Negocio', city: str(b.city, 60), phone, owner: name, email };
    back = SITE + 'demo/';
  } else throw new Fail('Tipo de pago desconocido.');
  if (!(order.amount > 0)) throw new Fail('No pudimos calcular el valor.');
  // Para un negocio nuevo, un código que solo tiene este navegador: con él, al volver, ve su usuario y contraseña
  const token = order.type === 'nuevo' ? rand(24) : '';
  if (token) order.tokh = await sha256(token);
  await fsCommit(env, [wSet('orders/' + id, order, false)]);
  const cents = Math.round(order.amount * 100);
  const sig = await sha256(ref + cents + 'COP' + env.WOMPI_INTEGRITY);
  const q = new URLSearchParams({ 'public-key': env.WOMPI_PUBLIC_KEY, currency: 'COP', 'amount-in-cents': String(cents), reference: ref, 'signature:integrity': sig, 'redirect-url': back + '?wompi=' + id });
  if (email) q.set('customer-data:email', email);
  if (name) q.set('customer-data:full-name', name);
  return json({ url: 'https://checkout.wompi.co/p/?' + q.toString(), orderId: id, amount: order.amount, token, test: isTest(env) });
}

/* ---------------- 2. aviso de Wompi ---------------- */
async function evento(req, env) {
  if (!on(env)) return json({ ok: false }, 200);
  const raw = await req.text(); let ev; try { ev = JSON.parse(raw) } catch { return json({ ok: false }, 400) }
  const props = ev.signature && ev.signature.properties || [];
  const val = path => path.split('.').reduce((o, k) => o == null ? o : o[k], ev.data);
  const calc = await sha256(props.map(val).join('') + ev.timestamp + env.WOMPI_EVENTS);
  const got = String(req.headers.get('x-event-checksum') || ev.signature && ev.signature.checksum || '').toLowerCase();
  if (!eq(calc, got)) return json({ ok: false, error: 'firma' }, 401);
  if (ev.event !== 'transaction.updated' || !ev.data || !ev.data.transaction) return json({ ok: true });
  if ((ev.environment === 'test') !== isTest(env)) return json({ ok: true, ignored: 'ambiente' });
  const r = await procesar(env, ev.data.transaction);
  return json({ ok: true, status: r.status });
}

/* ---------------- 3. al volver de Wompi ---------------- */
async function estado(url, req, env) {
  if (!on(env)) throw new Fail('Wompi está apagado.', 503);
  const txid = str(url.searchParams.get('id'), 80), oid = str(url.searchParams.get('o'), 40);
  let res = null;
  if (txid && /^[\w-]+$/.test(txid)) {
    const r = await fetch(`${wompiApi(env)}/transactions/${encodeURIComponent(txid)}`);
    if (r.ok) { const tx = (await r.json()).data; if (tx) res = await procesar(env, tx) }
  }
  if (!res && /^wom_\w+$/.test(oid)) { const o = (await fsGet(env, 'orders/' + oid))?.data; if (o) res = { order: o, status: o.wst || 'iniciado' } }
  if (!res) throw new Fail('No encontramos ese pago.', 404);
  const o = res.order || {};
  const out = { status: res.status, type: o.type, done: o.status === 'aprobada', manual: o.status === 'pendiente', amount: o.amount, ref: o.ref, months: o.months, mod: o.mod || '', due: res.due || null };
  // Negocio nuevo: la contraseña temporal se entrega una sola vez, a quien tiene el código de su navegador
  const token = str(req.headers.get('x-natara-token'), 60);
  if (o.type === 'nuevo' && o.status === 'aprobada' && token && o.tokh && eq(await sha256(token), o.tokh)) {
    const priv = await fsGet(env, 'wompi_priv/' + o.id);
    out.email = o.email; out.business = o.business; out.owner = o.owner;
    if (priv && priv.data.pass) { out.pass = priv.data.pass; await fsCommit(env, [wMerge('wompi_priv/' + o.id, { pass: '', shownAt: Date.now() }, priv.updateTime)]) }
    else out.passShown = true;
  }
  return json(out);
}

/* ---------------- activar lo pagado (una sola vez, aunque lleguen el aviso y el regreso a la vez) ---------------- */
async function procesar(env, tx) {
  const m = /^NTR-([A-Z0-9]+)$/.exec(String(tx.reference || ''));
  if (!m) return { status: 'ajeno' };
  const oid = 'wom_' + m[1].toLowerCase();
  for (let intento = 0; intento < 3; intento++) {
    const got = await fsGet(env, 'orders/' + oid); if (!got) return { status: 'ajeno' };
    const o = got.data;
    if (o.status === 'aprobada' || o.status === 'pendiente' || o.wst === 'procesando' && Date.now() - (o.wclaim || 0) < 60000) return { order: o, status: o.wst || tx.status };
    if (tx.status !== 'APPROVED') {
      if (o.wst !== tx.status && ['DECLINED', 'VOIDED', 'ERROR', 'PENDING'].includes(tx.status)) await fsCommit(env, [wMerge('orders/' + oid, { wst: tx.status, wtx: String(tx.id || '') }, got.updateTime)]);
      return { order: { ...o, wst: tx.status }, status: tx.status };
    }
    // El valor pagado tiene que ser exactamente el del pedido
    if (tx.currency !== 'COP' || Number(tx.amount_in_cents) !== Math.round(o.amount * 100)) {
      await fsCommit(env, [wMerge('orders/' + oid, { wst: 'MONTO', status: 'pendiente', wtx: String(tx.id || ''), wnote: `Wompi aprobó ${money(Number(tx.amount_in_cents) / 100)}, pero el pedido era de ${money(o.amount)}. Revísalo antes de aprobar.` }, got.updateTime)]);
      return { order: { ...o, status: 'pendiente' }, status: 'MONTO' };
    }
    // Reservar el pedido: si otro proceso lo tomó primero, se vuelve a leer
    const claimed = await fsCommit(env, [wMerge('orders/' + oid, { wst: 'procesando', wclaim: Date.now(), wtx: String(tx.id || '') }, got.updateTime)]);
    if (!claimed) continue;
    const fresh = await fsGet(env, 'orders/' + oid);
    try { return await activar(env, fresh.data, fresh.updateTime, tx) }
    catch (e) {
      console.error('activar', e && e.stack || e);
      await fsCommit(env, [wMerge('orders/' + oid, { wst: 'APPROVED', status: 'pendiente', wnote: 'Wompi aprobó el pago, pero no se pudo activar solo. Apruébalo desde la consola.' })]).catch(() => {});
      return { order: { ...o, status: 'pendiente' }, status: 'APPROVED' };
    }
  }
  return { status: 'ocupado' };
}

async function activar(env, o, ut, tx) {
  const now = Date.now(), pid = 'p' + rand(10), mid = 'm' + rand(10);
  const pay = { id: pid, amount: o.amount, at: now, method: 'Wompi', ref: o.ref, wtx: String(tx.id || ''), wmethod: String(tx.payment_method_type || '') };
  const done = { status: 'aprobada', wst: 'APPROVED', doneAt: now };
  if (o.type === 'renovacion') {
    const tg = await fsGet(env, 'tenants/' + o.tid); if (!tg) throw new Error('sin negocio');
    const t = tg.data; const due = addMonths(Math.max(t.due || 0, sod(now)), o.months || 1);
    const ok = await fsCommit(env, [
      wMerge('tenants/' + o.tid, { due, status: 'activo', trial: false }, tg.updateTime),
      wSet('payments/' + pid, { ...pay, tid: o.tid, concept: o.months === 12 ? 'Anualidad' : 'Mensualidad' }),
      wSet('messages/' + mid, { id: mid, to: o.tid, kind: 'vencimiento', title: 'Recibimos tu pago', body: `Confirmamos tu pago de ${money(o.amount)} con Wompi (ref. ${o.ref}). Tu cuenta queda activa hasta el ${fdate(due)}. ¡Gracias!`, at: now, readBy: [] }),
      wMerge('orders/' + o.id, done, ut)]);
    if (!ok) throw new Error('conflicto');
    return { order: { ...o, ...done }, status: 'APPROVED', due };
  }
  if (o.type === 'modulo') {
    const tg = await fsGet(env, 'tenants/' + o.tid); if (!tg) throw new Error('sin negocio');
    const t = tg.data; const it = o.mod === 'implementacion' ? { name: 'Implementación asistida' } : modById(o.mod);
    const patch = o.mod === 'implementacion' ? { setupPaid: true } : { mods: [...new Set([...(t.mods || []), o.mod])] };
    const body = o.mod === 'implementacion' ? `Confirmamos tu pago de ${money(o.amount)} con Wompi (ref. ${o.ref}). Te escribiremos por WhatsApp para acordar el día. Ten a mano tu lista de productos o fotos del inventario.`
      : `Confirmamos tu pago de ${money(o.amount)} con Wompi (ref. ${o.ref}). Ya tienes ${it.name} en tu menú. Desde tu próxima cuota pagas ${money(fee((await fsGet(env, 'config/global'))?.data || {}, { ...t, ...patch }))} al mes.`;
    const ok = await fsCommit(env, [
      wMerge('tenants/' + o.tid, patch, tg.updateTime),
      wSet('payments/' + pid, { ...pay, tid: o.tid, concept: o.mod === 'implementacion' ? 'Implementación asistida' : `Módulo ${it.name} (primer mes)` }),
      wSet('messages/' + mid, { id: mid, to: o.tid, kind: o.mod === 'implementacion' ? 'aviso' : 'promo', title: o.mod === 'implementacion' ? 'Recibimos tu pago de la implementación' : `Activamos ${it.name}`, body, at: now, readBy: [] }),
      wMerge('orders/' + o.id, done, ut)]);
    if (!ok) throw new Error('conflicto');
    return { order: { ...o, ...done }, status: 'APPROVED' };
  }
  // Negocio nuevo: usuario, negocio, pago y bienvenida
  const pass = genTemp();
  const uid = await signUp(o.email, pass);
  if (!uid) {
    await fsCommit(env, [wMerge('orders/' + o.id, { wst: 'APPROVED', status: 'pendiente', wnote: `Wompi aprobó el pago, pero el correo ${o.email} ya tenía cuenta. Créale el negocio a mano.` }, ut)]);
    return { order: { ...o, status: 'pendiente' }, status: 'APPROVED' };
  }
  const p = planById(o.plan) || PLANS[0];
  const tid = 't' + rand(10);
  const t = { id: tid, name: o.business, type: o.btype || 'Negocio', city: o.city || '', phone: o.phone, plan: p.id, mods: [...p.mods, ...(o.mods || []).filter(m => !p.mods.includes(m))], status: 'activo', v2: true, due: sod(addMonths(now, o.months || 1)), since: sod(now), ...(o.setup ? { setupPaid: true } : {}) };
  const u = { id: uid, tid, name: o.owner, role: 'dueno', email: o.email, mustChange: true, perms: [], active: true };
  const ok = await fsCommit(env, [
    wSet('tenants/' + tid, t, false),
    wSet('users/' + uid, u, false),
    wSet('payments/' + pid, { ...pay, tid, concept: `Compra desde la demo (${o.months === 12 ? 'anual' : 'mensual'})` }),
    wSet('messages/' + mid, { id: mid, to: tid, kind: 'aviso', title: `Bienvenido a Natara, ${o.owner.split(' ')[0]}`, body: 'Tu cuenta está lista. Empieza cargando tu inventario desde Excel o creando tus productos.', at: now, readBy: [] }),
    wSet('wompi_priv/' + o.id, { pass, at: now }),
    wMerge('orders/' + o.id, { ...done, tid }, ut)]);
  if (!ok) throw new Error('conflicto');
  return { order: { ...o, ...done, tid }, status: 'APPROVED' };
}

/* =====================================================================
   PRUEBA GRATIS DE 7 DÍAS
   - Al contratar desde la demo se crea el negocio y el usuario al instante, sin pagar (trial: true).
   - Al terminar los 7 días la cuenta se bloquea hasta que paguen (sin días de gracia).
   - Si 3 días después siguen sin pagar, se borran todos sus datos, pero SOLO si antes les llegó el aviso por correo.
   - Un correo y un celular solo pueden usar la prueba una vez (trials/…), aunque después se borren los datos.
   ===================================================================== */
const TRIAL_DAYS = 7, TRIAL_DELETE_DAYS = 3, TRIALS_PER_IP_DAY = 3;
const WA = '314 661 9135', ADMIN = 'samanat2026@gmail.com';
const mailOn = env => !!(env.EMAILJS_PRIVATE && env.EMAILJS_AVISO);
const fmtPhone = d => d.length === 10 ? `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}` : d;

async function prueba(req, env) {
  if (!env.FB_SA) throw new Fail('La prueba gratis no está disponible en este momento.', 503);
  let b; try { b = await req.json() } catch { throw new Fail('Datos inválidos') }
  const p = planById(b.plan); if (!p) throw new Fail('Elige un plan.');
  const email = str(b.email, 120).toLowerCase(), owner = str(b.owner, 120), business = str(b.business, 120);
  const ph = str(b.phone, 30).replace(/\D/g, '').replace(/^57(?=3\d{9}$)/, '');
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw new Fail('Revisa el correo.');
  if (!business || !owner) throw new Fail('Completa el nombre del negocio y tu nombre.');
  if (ph.length !== 10) throw new Fail('Revisa el celular: debe tener 10 dígitos.');
  const extra = [...new Set((Array.isArray(b.mods) ? b.mods : []).map(m => str(m, 40)))].filter(m => modById(m) && !p.mods.includes(m) && m !== 'lector');
  const now = Date.now(), today = sod(now);
  // Límite por conexión, para que nadie llene la base de pruebas falsas
  const ip = req.headers.get('cf-connecting-ip') || '';
  const ipKey = 'trial_ip/' + (await sha256('ip:' + ip)).slice(0, 40);
  const eKey = 'trials/e_' + await sha256('e:' + email), pKey = 'trials/p_' + await sha256('p:' + ph);
  const [ipDoc, eDoc, pDoc, users] = await Promise.all([fsGet(env, ipKey), fsGet(env, eKey), fsGet(env, pKey), fsQuery(env, 'users', 'email', email, 5)]);
  const n = ipDoc && ipDoc.data.day === today ? ipDoc.data.n || 0 : 0;
  if (ip && n >= TRIALS_PER_IP_DAY) throw new Fail(`Ya se crearon varias pruebas desde esta conexión hoy. Escríbenos por WhatsApp al ${WA} y te ayudamos.`, 429);
  if (users.some(u => u.active !== false && !u.archived)) throw new Fail('Ese correo ya tiene una cuenta en Natara. Entra con él o usa otro correo.', 409);
  if (eDoc || pDoc) throw new Fail(`Ese ${eDoc ? 'correo' : 'celular'} ya usó la prueba gratis. Para seguir con Natara escríbenos por WhatsApp al ${WA}.`, 409);
  const pass = genTemp();
  const uid = await signUp(email, pass);
  if (!uid) throw new Fail('Ese correo ya tiene una cuenta en Natara. Entra con él o usa otro correo.', 409);
  const tid = 't' + rand(10), mid = 'm' + rand(10), due = now + TRIAL_DAYS * DAY;
  const t = { id: tid, name: business, type: str(b.btype, 60) || 'Negocio', city: str(b.city, 60), phone: fmtPhone(ph), plan: p.id, mods: [...p.mods, ...extra], status: 'activo', v2: true, due, since: today, trial: true, trialAt: now };
  const u = { id: uid, tid, name: owner, role: 'dueno', email, mustChange: true, perms: [], active: true };
  let ok = false;
  try {
    ok = await fsCommit(env, [
      wSet('tenants/' + tid, t, false),
      wSet('users/' + uid, u, false),
      wSet('messages/' + mid, { id: mid, to: tid, kind: 'aviso', title: `Bienvenido a Natara, ${owner.split(' ')[0]}`, body: `Tu prueba gratis de ${TRIAL_DAYS} días va hasta el ${fdate(due)}. Empieza cargando tu inventario desde Excel o creando tus productos. Para seguir después, toca Pagar mi cuota en Mi plan.`, at: now, readBy: [] }),
      wSet(eKey, { at: now, tid }, false),
      wSet(pKey, { at: now, tid }, false),
      wSet(ipKey, { day: today, n: n + 1 })]);
  } catch (e) { await authDelete(env, [uid]).catch(() => {}); throw e }
  if (!ok) { await authDelete(env, [uid]).catch(() => {}); throw new Fail('Ese correo o celular ya usó la prueba gratis.', 409) }
  return json({ ok: true, email, pass, business, owner, due, tid });
}

async function sendMail(env, cfg, to, toName, subject, message) {
  const c = { service: 'service_3bmy9mk', key: 'JKLQXaLvFb22L5iDo', ...(cfg.emailjs || {}) };
  const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ service_id: c.service, template_id: env.EMAILJS_AVISO, user_id: c.key, accessToken: env.EMAILJS_PRIVATE, template_params: { to_email: to, to_name: toName, subject, message, from_name: 'Samanat', name: 'Samanat', email: ADMIN } }) });
  if (!r.ok) throw new Error('emailjs ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

async function barrido(env) {
  if (!env.FB_SA) return { skip: 'falta FB_SA' };
  const cfg = (await fsGet(env, 'config/global'))?.data || {};
  const list = await fsQueryDocs(env, 'tenants', 'trial', true, 500);
  const out = [];
  for (const d of list) {
    try { out.push({ tid: d.data.id, r: await revisarPrueba(env, cfg, d) }) }
    catch (e) { console.error('prueba', d.data.id, e && e.stack || e); out.push({ tid: d.data.id, r: 'error' }) }
  }
  return out;
}

async function revisarPrueba(env, cfg, d) {
  const t = d.data, now = Date.now(), tid = t.id || d.path.split('/')[1];
  if (t.status !== 'activo') return 'suspendido por Samanat';
  // Si reportó un pago con Bre-B, Samanat lo revisa: no se avisa ni se borra
  const pend = (await fsGet(env, 'orders/pend_' + tid))?.data;
  if (pend && pend.status === 'pendiente') return 'pago reportado';
  const owner = (await fsQuery(env, 'users', 'tid', tid, 20)).find(u => u.role === 'dueno' && u.active !== false && !u.archived);
  const del = t.due + TRIAL_DELETE_DAYS * DAY;
  const mark = async (k) => { await fsCommit(env, [wMerge('tenants/' + tid, { [k]: Date.now() })]) };
  const mail = async (k, subject, body) => {
    if (!mailOn(env)) return 'sin correo configurado';
    if (!owner || !owner.email) return 'sin dueño';
    const first = (owner.name || '').split(' ')[0] || '';
    await sendMail(env, cfg, owner.email, first, subject, `Hola ${first},\n\n${body}\n\nCualquier duda, escríbenos por WhatsApp al ${WA} o responde este correo.\n\nEquipo Samanat · Cuentas claras, negocio sano`);
    await mark(k); return 'aviso ' + k;
  };
  const cuota = `${money(fee(cfg, t))} al mes, o ${money(fee(cfg, t) * CAT.annual)} al año (2 meses gratis)`;
  const pagar = `Entra a ${SITE} con tu correo, toca Pagar mi cuota y paga ${cuota}. Se activa apenas se confirme el pago y no pierdes nada de lo que ya hiciste.`;
  if (now < t.due) {
    if (now >= t.due - 2 * DAY && !t.tm1) return mail('tm1', `Tu prueba de Natara termina el ${fdate(t.due)}`,
      `tu prueba gratis de Natara para ${t.name} termina el ${fdate(t.due)}.\n\nPara seguir usándola sin interrupciones: ${pagar}`);
    return 'en prueba';
  }
  if (!t.tm2) return mail('tm2', 'Tu prueba gratis de Natara terminó',
    `tu prueba gratis de Natara para ${t.name} terminó el ${fdate(t.due)} y el acceso quedó en pausa.\n\nTus datos siguen guardados hasta el ${fdate(del)}. Si para esa fecha no recibimos tu pago, borraremos tu cuenta y todos los datos de ${t.name} (productos, inventario, ventas y caja), y no se podrán recuperar.\n\nPara seguir: ${pagar}`);
  if (!t.tm3) {
    if (now >= del - DAY && now - t.tm2 >= DAY) return mail('tm3', `Último aviso: mañana borramos los datos de ${t.name}`,
      `este es el último aviso: tu prueba gratis de Natara terminó el ${fdate(t.due)} y no hemos recibido tu pago.\n\nA partir del ${fdate(del)} borraremos tu cuenta y todos los datos de ${t.name}. Si quieres conservarlos: ${pagar}`);
    return 'esperando último aviso';
  }
  // Borrar solo si ya pasaron los 3 días y llegaron los dos avisos con tiempo
  if (now >= del && now - t.tm2 >= 2 * DAY && now - t.tm3 >= 12 * 3600000) {
    await borrarNegocio(env, tid);
    if (mailOn(env)) await sendMail(env, cfg, ADMIN, 'Samanat', `Prueba borrada: ${t.name}`,
      `Borramos la prueba gratis de ${t.name} (${t.type || '-'}, ${t.city || '-'}) porque no pagó.\n\nDueño: ${owner ? owner.name + ' · ' + owner.email : '-'}\nCelular: ${t.phone || '-'}\nPlan que probó: ${(planById(t.plan) || {}).name || t.plan}\nInició: ${fdate(t.trialAt || t.since)} · terminó: ${fdate(t.due)}`).catch(e => console.warn('aviso admin', e));
    return 'borrado';
  }
  return 'esperando borrado';
}

// Borra el negocio y todo lo suyo: subcolecciones, usuarios (y sus cuentas de acceso), mensajes, solicitudes y actividad.
// Los pagos y pedidos se conservan para las cuentas de Samanat (igual que al eliminar un cliente desde la consola).
async function borrarNegocio(env, tid) {
  const base = 'tenants/' + tid;
  const h = async () => ({ authorization: 'Bearer ' + await gToken(env), 'content-type': 'application/json' });
  const colls = []; let tok = '';
  do {
    const r = await fetch(`${FS}/${base}:listCollectionIds`, { method: 'POST', headers: await h(), body: JSON.stringify({ pageSize: 100, ...(tok ? { pageToken: tok } : {}) }) });
    if (!r.ok) throw new Error('listCollectionIds ' + r.status);
    const j = await r.json(); colls.push(...(j.collectionIds || [])); tok = j.nextPageToken || '';
  } while (tok);
  const delAll = async names => { for (let i = 0; i < names.length; i += 400) await fsCommit(env, names.slice(i, i + 400).map(n => ({ delete: docName(n) }))) };
  for (const c of colls) {
    for (let k = 0; k < 500; k++) {
      const r = await fetch(`${FS}/${base}/${c}?pageSize=300`, { headers: await h() });
      if (!r.ok) throw new Error('list ' + c + ' ' + r.status);
      const docs = ((await r.json()).documents || []).map(x => x.name.split('/documents/')[1]);
      if (!docs.length) break; await delAll(docs);
    }
  }
  const where = async (coll, field) => { for (let k = 0; k < 500; k++) { const docs = await fsQueryDocs(env, coll, field, tid, 300); if (!docs.length) break; await delAll(docs.map(x => x.path)) } };
  await where('messages', 'to'); await where('requests', 'tid'); await where('activity', 'tid');
  const users = await fsQueryDocs(env, 'users', 'tid', tid, 300);
  const uids = users.map(x => x.path.split('/')[1]);
  await delAll([...users.map(x => x.path), ...uids.map(u => 'presence/' + u), 'stats/' + tid, base]);
  await authDelete(env, uids);
}

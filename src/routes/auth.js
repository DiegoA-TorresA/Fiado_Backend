const r = require('express').Router();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const config = require('../config');
const { wrap } = require('../middleware');
const V = require('../validate');
const { sha } = require('../services/tokens');

const limiter = () => rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.loginMax,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (q, s) => s.status(429).json({ error: 'Demasiados intentos. Intenta de nuevo más tarde.' }),
});

const businessDocument = (type, value) => {
  const tipo = V.oneOf(type, 'tipo de documento', ['DNI', 'RUC']);
  const digits = tipo === 'RUC' ? 11 : 8;
  return {
    tipo,
    numero: V.str(value, tipo, { re: new RegExp(`^\\d{${digits}}$`), msg: `${tipo} debe tener ${digits} dígitos` }),
  };
};

const sign = (u, role, customerId, tipoDocumento) => jwt.sign({
  id: u.id, storeId: u.store_id ?? null, role, customerId: customerId ?? null, tipoDocumento: tipoDocumento ?? null,
}, config.jwtSecret, { expiresIn: '8h', algorithm: 'HS256' });

const DUMMY = bcrypt.hashSync('dummy-password', 10);

async function createStoreAccount(body, initialStatus = 'ACTIVE') {
  const b = body || {};
  const doc = businessDocument(b.tipoDocumento || 'RUC', b.documento);
  const nombre = V.str(b.nombre, 'nombre', { max: 120 });
  const giro = V.oneOf(b.giro, 'giro', V.GIROS);
  const email = V.email(b.email);
  const password = V.password(b.password);
  const dniPersonal = doc.tipo === 'RUC'
    ? V.str(b.dniPersonal, 'DNI personal', { re: /^\d{8}$/, msg: 'El DNI personal debe tener 8 dígitos' })
    : null;
  const opt = (v, label, max, re, msg) =>
    (v === undefined || v === null || String(v).trim() === '')
      ? null
      : V.str(v, label, { max, ...(re ? { re, msg } : {}) });
  const ownerName = opt(b.nombreTitular ?? b.ownerName, 'nombre del titular', 120);
  const telefono = opt(b.telefono, 'teléfono', 20, /^[0-9+\-() ]{6,20}$/, 'Teléfono no válido');
  const direccion = opt(b.direccion, 'dirección', 160);
  const status = V.oneOf(initialStatus, 'estado inicial', ['PENDING', 'ACTIVE']);
  const hash = await bcrypt.hash(password, 10);
  const result = await db.tx(async c => {
    const { rows: reservedRows } = await c.query(
      'SELECT id FROM platform_admins WHERE email = $1 OR (tipo_documento = $2 AND documento = $3)',
      [email, doc.tipo, doc.numero]
    );
    if (reservedRows[0]) throw new V.HttpError(409, 'El correo o documento ya está reservado');
    const { rows: storeRows } = await c.query(
      `INSERT INTO stores (ruc, tipo_documento, documento, owner_dni, owner_name, nombre_comercial, giro, telefono, direccion, contact_email, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [doc.tipo === 'RUC' ? doc.numero : null, doc.tipo, doc.numero, dniPersonal, ownerName, nombre, giro, telefono, direccion, email, status]
    );
    const storeId = storeRows[0].id;
    const { rows: userRows } = await c.query(
      `INSERT INTO users (store_id, email, password_hash, role, active)
       VALUES ($1, $2, $3, 'ADMIN', TRUE) RETURNING id`,
      [storeId, email, hash]
    );
    return { userId: userRows[0].id, storeId, doc, nombre, giro, email, ownerName, telefono, direccion, status };
  });
  return result;
}

r.post('/register-store', wrap(async (q, s) => {
  const result = await createStoreAccount(q.body, 'PENDING');
  s.status(201).json({
    pendingApproval: true,
    storeId: result.storeId,
    nombre: result.nombre,
    email: result.email,
    documento: result.doc.numero,
    status: result.status,
    message: 'Solicitud registrada. Un administrador revisará tus datos y activará tu cuenta.',
  });
}));

r.post('/login', limiter(), wrap(async (q, s) => {
  const b = q.body || {};
  const raw = V.str(b.identifier ?? b.email, 'correo, RUC o DNI', {
    max: 120,
    msg: 'Ingresa tu correo electrónico, RUC (11 dígitos) o DNI (8 dígitos)',
  });
  const password = V.str(b.password, 'contraseña', { max: 72 });
  const chosenStoreId = b.storeId !== undefined && b.storeId !== null && b.storeId !== ''
    ? V.num(b.storeId, 'negocio', { min: 1, int: true })
    : null;

  // 1) Acceso por RUC de 11 dígitos (comercios)
  if (/^\d{11}$/.test(raw)) {
    const { rows: paRows } = await db.query(
      `SELECT id, password_hash FROM platform_admins WHERE tipo_documento = 'RUC' AND documento = $1`,
      [raw]
    );
    if (paRows[0]) {
      const ok = await bcrypt.compare(password, paRows[0].password_hash);
      if (!ok) throw new V.HttpError(401, 'Credenciales inválidas');
      return s.json({ token: sign({ id: paRows[0].id }, 'SUPERADMIN'), role: 'SUPERADMIN' });
    }
    const { rows: storeUsers } = await db.query(
      `SELECT u.id, u.store_id, u.password_hash, u.role, u.active, s.tipo_documento, s.status
       FROM stores s
       JOIN users u ON u.store_id = s.id AND u.role = 'ADMIN'
       WHERE (s.ruc = $1 OR s.documento = $1)`,
      [raw]
    );
    const user = storeUsers[0];
    const ok = await bcrypt.compare(password, user?.password_hash || DUMMY);
    if (!user || !user.password_hash || !ok) throw new V.HttpError(401, 'Credenciales inválidas');
    if (user.status === 'PENDING') {
      throw new V.HttpError(403, 'Tu solicitud de registro aún está pendiente de aprobación por el administrador.');
    }
    if (!user.active || user.status !== 'ACTIVE') {
      throw new V.HttpError(403, 'Esta cuenta se encuentra desactivada. Contacta al administrador.');
    }
    return s.json({
      token: sign(user, 'ADMIN', null, user.tipo_documento),
      role: 'ADMIN',
      customerId: null,
      storeId: user.store_id,
      tipoDocumento: user.tipo_documento,
    });
  }

  // 2) Acceso por DNI de 8 dígitos (clientes con crédito)
  if (/^\d{8}$/.test(raw)) {
    const params = chosenStoreId ? [raw, chosenStoreId] : [raw];
    const { rows: users } = await db.query(
      `SELECT u.id, u.store_id, u.password_hash, u.role, c.id AS customer_id,
         s.tipo_documento, s.nombre_comercial, s.giro
       FROM customers c
       JOIN stores s ON s.id = c.store_id
       JOIN users u ON u.id = c.user_id
       WHERE c.dni = $1 AND u.active = TRUE AND s.status = 'ACTIVE'
         ${chosenStoreId ? 'AND s.id = $2' : ''}
       ORDER BY s.nombre_comercial`,
      params
    );
    const matches = [];
    for (const user of users.length ? users : [{ password_hash: null }]) {
      if (await bcrypt.compare(password, user.password_hash || DUMMY) && user.password_hash) matches.push(user);
    }
    if (!matches.length) throw new V.HttpError(401, 'Credenciales inválidas');
    if (matches.length > 1) {
      return s.json({
        selectStore: true,
        stores: matches.map(m => ({ storeId: m.store_id, nombre: m.nombre_comercial, giro: m.giro })),
      });
    }
    const [user] = matches;
    return s.json({
      token: sign(user, 'CLIENTE', user.customer_id, user.tipo_documento),
      role: 'CLIENTE',
      customerId: user.customer_id,
      storeId: user.store_id,
      tipoDocumento: user.tipo_documento,
    });
  }

  // 3) Acceso por correo electrónico (Admin Global, Comercios y Clientes)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    throw V.bad('Ingresa un correo electrónico válido, un RUC (11 dígitos) o un DNI (8 dígitos)');
  }
  const email = raw.toLowerCase();

  const { rows: paRows } = await db.query('SELECT id, email, password_hash FROM platform_admins WHERE email = $1', [email]);
  const platformAdmin = paRows[0];
  if (platformAdmin) {
    const ok = await bcrypt.compare(password, platformAdmin.password_hash);
    if (!ok) throw new V.HttpError(401, 'Credenciales inválidas');
    return s.json({ token: sign({ id: platformAdmin.id }, 'SUPERADMIN'), role: 'SUPERADMIN' });
  }

  const params = chosenStoreId ? [email, chosenStoreId] : [email];
  const { rows: userRows } = await db.query(
    `SELECT u.id, u.store_id, u.password_hash, u.role, u.active, c.id AS customer_id,
       s.tipo_documento, s.nombre_comercial, s.giro, s.status
     FROM users u
     JOIN stores s ON s.id = u.store_id
     LEFT JOIN customers c ON c.user_id = u.id
     WHERE (u.email = $1 OR LOWER(c.email) = $1)
       ${chosenStoreId ? 'AND s.id = $2' : ''}
     ORDER BY CASE WHEN u.role = 'ADMIN' THEN 0 ELSE 1 END, s.nombre_comercial`,
    params
  );

  const matches = [];
  for (const user of userRows.length ? userRows : [{ password_hash: null }]) {
    if (await bcrypt.compare(password, user.password_hash || DUMMY) && user.password_hash) matches.push(user);
  }
  if (!matches.length) throw new V.HttpError(401, 'Credenciales inválidas');
  const activeMatches = matches.filter(m => m.active && m.status === 'ACTIVE');
  if (!activeMatches.length) {
    if (matches.some(m => m.status === 'PENDING')) {
      throw new V.HttpError(403, 'Tu solicitud de registro aún está pendiente de aprobación por el administrador.');
    }
    throw new V.HttpError(403, 'Esta cuenta se encuentra desactivada. Contacta al administrador.');
  }
  if (activeMatches.length > 1) {
    return s.json({
      selectStore: true,
      stores: activeMatches.map(m => ({ storeId: m.store_id, nombre: m.nombre_comercial, giro: m.giro })),
    });
  }
  const [user] = activeMatches;
  s.json({
    token: sign(user, user.role, user.customer_id, user.tipo_documento),
    role: user.role,
    customerId: user.customer_id,
    storeId: user.store_id,
    tipoDocumento: user.tipo_documento,
  });
}));

r.post('/customer-login', limiter(), wrap(async (q, s) => {
  const b = q.body || {};
  const password = V.str(b.password, 'contraseña', { max: 72 });
  const nombreNegocio = V.str(b.nombreNegocio, 'nombre del negocio', { max: 120 });
  const dni = V.str(b.dni, 'DNI personal', { re: /^\d{8}$/, msg: 'DNI debe tener 8 dígitos' });
  const { rows: users } = await db.query(
    `SELECT u.*, c.id AS customer_id, s.tipo_documento FROM customers c
     JOIN stores s ON s.id = c.store_id JOIN users u ON u.id = c.user_id
     WHERE (LOWER(s.nombre_comercial) = LOWER($1) OR s.documento = $1) AND c.dni = $2 AND u.active = TRUE AND s.status = 'ACTIVE'`,
    [nombreNegocio, dni]
  );
  const matches = [];
  for (const user of users.length ? users : [{ password_hash: null }]) {
    if (await bcrypt.compare(password, user.password_hash || DUMMY) && user.password_hash) matches.push(user);
  }
  if (!matches.length) throw new V.HttpError(401, 'Credenciales inválidas');
  if (matches.length > 1) throw new V.HttpError(409, 'Hay más de un negocio con esos datos. Ingresa el RUC o DNI del negocio.');
  const [user] = matches;
  s.json({
    token: sign(user, 'CLIENTE', user.customer_id, user.tipo_documento),
    role: 'CLIENTE',
    customerId: user.customer_id,
    storeId: user.store_id,
    tipoDocumento: user.tipo_documento,
  });
}));

r.post('/set-password', limiter(), wrap(async (q, s) => {
  const b = q.body || {};
  const token = V.str(b.token, 'token', { min: 64, max: 64, re: /^[0-9a-f]{64}$/, msg: 'Enlace inválido o vencido' });
  const { rows } = await db.query(
    `SELECT t.user_id, c.dni FROM password_tokens t
     JOIN customers c ON c.user_id = t.user_id JOIN users u ON u.id = t.user_id
     JOIN stores st ON st.id = u.store_id
     WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW() AND u.active = TRUE AND st.status = 'ACTIVE'`,
    [sha(token)]
  );
  const t = rows[0];
  if (!t) throw new V.HttpError(400, 'Enlace inválido o vencido');
  const hash = await bcrypt.hash(V.password(b.password, t.dni), 10);
  await db.tx(async c => {
    await c.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, t.user_id]);
    await c.query('UPDATE password_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [t.user_id]);
  });
  s.json({ ok: true });
}));

r.createStoreAccount = createStoreAccount;
module.exports = r;

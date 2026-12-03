const r = require('express').Router();
const db = require('../db');
const svc = require('../services/creditService');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { wrap, auth } = require('../middleware');
const V = require('../validate');
const { issue } = require('../services/tokens');
const { createStoreAccount } = require('./auth');

const ADMIN = auth(['ADMIN']);
const id = (v, n = 'id') => V.num(v, n, { min: 1, int: true });
const UNIDADES = ['unidad', 'kg', 'g', 'litro', 'ml', 'paquete', 'caja', 'docena', 'servicio'];

const slugFromName = nombre => {
  const parts = String(nombre || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return parts.slice(0, 2).join('.') || 'cliente';
};

async function buildClientUserEmail(conn, nombre, correo, storeId) {
  const cleanEmail = correo ? correo.toLowerCase() : null;
  const isAvailable = async candidate => {
    const { rows: u } = await conn.query('SELECT 1 FROM users WHERE email = $1', [candidate]);
    if (u.length) return false;
    const { rows: pa } = await conn.query('SELECT 1 FROM platform_admins WHERE email = $1', [candidate]);
    return pa.length === 0;
  };
  if (cleanEmail && await isAvailable(cleanEmail)) return cleanEmail;
  const base = slugFromName(nombre);
  const candidates = [`${base}@cliente.fiado.pe`, `${base}.tienda${storeId}@cliente.fiado.pe`];
  for (const cand of candidates) {
    if (await isAvailable(cand)) return cand;
  }
  for (let n = 2; n < 1000; n++) {
    const cand = `${base}.${n}@cliente.fiado.pe`;
    if (await isAvailable(cand)) return cand;
  }
  return `${base}.${Date.now()}@cliente.fiado.pe`;
}

r.get('/me', auth(['SUPERADMIN', 'ADMIN', 'CLIENTE']), wrap(async (q, s) => {
  if (q.user.role === 'SUPERADMIN') {
    const { rows } = await db.query('SELECT email, tipo_documento, documento FROM platform_admins WHERE id = $1', [q.user.id]);
    const u = rows[0];
    return s.json({ role: q.user.role, email: u.email, tipoDocumento: u.tipo_documento, documento: u.documento });
  }
  if (q.user.platformAdmin) {
    const { rows } = await db.query(
      `SELECT u.email, s.nombre_comercial, s.tipo_documento, s.documento, s.giro, s.owner_dni
       FROM stores s JOIN users u ON u.store_id = s.id AND u.role = 'ADMIN' WHERE s.id = $1`,
      [q.user.storeId]
    );
    const u = rows[0];
    if (!u) throw new V.HttpError(404, 'Negocio no encontrado');
    return s.json({
      role: 'ADMIN', platformAdmin: true, storeId: q.user.storeId, email: u.email,
      comercio: u.nombre_comercial, giro: u.giro, ownerDni: u.owner_dni, tipoDocumento: u.tipo_documento, documento: u.documento,
    });
  }
  const { rows } = await db.query(
    `SELECT u.email, s.nombre_comercial, s.tipo_documento, s.documento, s.giro, s.owner_dni,
       c.nombre AS cliente_nombre, c.dni AS cliente_dni
     FROM users u
     JOIN stores s ON s.id = u.store_id
     LEFT JOIN customers c ON c.user_id = u.id
     WHERE u.id = $1 AND s.id = $2`,
    [q.user.id, q.user.storeId]
  );
  const u = rows[0];
  s.json({
    role: q.user.role, storeId: q.user.storeId, customerId: q.user.customerId,
    nombre: q.user.role === 'CLIENTE' ? (u.cliente_nombre || u.email) : u.nombre_comercial,
    email: u.email, comercio: u.nombre_comercial, giro: u.giro, ownerDni: u.owner_dni,
    tipoDocumento: q.user.role === 'CLIENTE' ? 'DNI' : u.tipo_documento,
    documento: q.user.role === 'CLIENTE' ? (u.cliente_dni || u.documento) : u.documento,
  });
}));

r.get('/notifications', auth(['SUPERADMIN', 'ADMIN', 'CLIENTE']), wrap(async (q, s) => {
  const today = V.today();
  const items = [];

  if (q.user.role === 'SUPERADMIN') {
    const { rows: pendingStores } = await db.query(
      `SELECT id, nombre_comercial AS nombre, giro FROM stores WHERE status = 'PENDING' ORDER BY id DESC LIMIT 10`
    );
    if (pendingStores.length) {
      const latest = pendingStores[0];
      items.push({
        id: `sa-pending-stores-${pendingStores.length}-${latest.id}`,
        severity: 'warning',
        title: `${pendingStores.length} solicitud${pendingStores.length === 1 ? '' : 'es'} de comercio por aprobar`,
        detail: `${latest.nombre} (${latest.giro}) espera revisión en el Panel general.`,
        href: '/superadmin/comercios',
      });
    }

    const { rows: overdue } = await db.query(
      `SELECT i.id, i.due_date AS "dueDate", (i.capital - i.paid_capital) AS "saldoCapital",
         c.nombre AS cliente, c.moneda, st.nombre_comercial AS comercio
       FROM installments i
       JOIN sales sa ON sa.id = i.sale_id
       JOIN customers c ON c.id = sa.customer_id
       JOIN stores st ON st.id = sa.store_id
       WHERE (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
         AND i.due_date < $1
       ORDER BY i.due_date ASC
       LIMIT 5`,
      [today]
    );
    if (overdue.length) {
      const first = overdue[0];
      items.push({
        id: `sa-overdue-${overdue.length}-${first.id}`,
        severity: 'danger',
        title: `${overdue.length} cuota${overdue.length === 1 ? '' : 's'} vencida${overdue.length === 1 ? '' : 's'} con mora`,
        detail: `${first.comercio} · ${first.cliente} (venc. ${first.dueDate})`,
        href: '/superadmin/actividad',
      });
    }

    const { rows: pendingRows } = await db.query(
      `SELECT COUNT(*) AS n
       FROM users u JOIN stores st ON st.id = u.store_id
       WHERE u.role = 'CLIENTE' AND u.active = TRUE AND st.status = 'ACTIVE' AND u.password_hash IS NULL`
    );
    const pendingN = Number(pendingRows[0]?.n || 0);
    if (pendingN > 0) {
      items.push({
        id: `sa-pending-${pendingN}`,
        severity: 'warning',
        title: `${pendingN} cliente${pendingN === 1 ? '' : 's'} sin clave activada`,
        detail: 'Pendientes de usar su enlace de activación en el portal.',
        href: '/superadmin/actividad',
      });
    }

    const { rows: disabledRows } = await db.query(
      `SELECT COUNT(*) AS n FROM stores WHERE status = 'DISABLED'`
    );
    const disabledN = Number(disabledRows[0]?.n || 0);
    if (disabledN > 0) {
      items.push({
        id: `sa-disabled-${disabledN}`,
        severity: 'info',
        title: `${disabledN} comercio${disabledN === 1 ? '' : 's'} inactivo${disabledN === 1 ? '' : 's'}`,
        detail: 'Revisa accesos suspendidos en el Panel general.',
        href: '/superadmin/comercios',
      });
    }

    const { rows: storeCountRows } = await db.query(`SELECT COUNT(*) AS n FROM stores WHERE status = 'ACTIVE'`);
    items.push({
      id: `sa-health-${storeCountRows[0]?.n || 0}`,
      severity: 'success',
      title: `${storeCountRows[0]?.n || 0} comercios operativos hoy`,
      detail: 'Plataforma Fiado funcionando con normalidad.',
      href: '/superadmin/estadisticas',
    });
  } else if (q.user.role === 'ADMIN') {
    const { rows: overdue } = await db.query(
      `SELECT i.id, i.due_date AS "dueDate", c.nombre AS cliente
       FROM installments i
       JOIN sales sa ON sa.id = i.sale_id
       JOIN customers c ON c.id = sa.customer_id
       WHERE sa.store_id = $1
         AND (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
         AND i.due_date < $2
       ORDER BY i.due_date ASC
       LIMIT 5`,
      [q.user.storeId, today]
    );
    if (overdue.length) {
      items.push({
        id: `ad-overdue-${overdue.length}-${overdue[0].id}`,
        severity: 'danger',
        title: `${overdue.length} cuota${overdue.length === 1 ? '' : 's'} vencida${overdue.length === 1 ? '' : 's'} en tu negocio`,
        detail: `${overdue[0].cliente} · venció el ${overdue[0].dueDate}`,
        href: '/estado-cuenta',
      });
    }

    const { rows: pending } = await db.query(
      `SELECT COUNT(*) AS n FROM customers c JOIN users u ON u.id = c.user_id
       WHERE c.store_id = $1 AND c.activo = TRUE AND u.password_hash IS NULL`,
      [q.user.storeId]
    );
    const pn = Number(pending[0]?.n || 0);
    if (pn > 0) {
      items.push({
        id: `ad-pending-${pn}`,
        severity: 'warning',
        title: `${pn} cliente${pn === 1 ? '' : 's'} aún no activa${pn === 1 ? '' : 'n'} su portal`,
        detail: 'Puedes reenviar el enlace desde la lista de clientes.',
        href: '/admin/clientes',
      });
    }

    if (!items.length) {
      items.push({
        id: 'ad-ok',
        severity: 'success',
        title: 'Tu cartera está al día',
        detail: 'No tienes cuotas vencidas ni alertas pendientes.',
        href: '/estado-cuenta',
      });
    }
  } else {
    const { rows: overdue } = await db.query(
      `SELECT i.id, i.due_date AS "dueDate"
       FROM installments i JOIN sales sa ON sa.id = i.sale_id
       WHERE sa.customer_id = $1
         AND (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
         AND i.due_date < $2
       ORDER BY i.due_date ASC
       LIMIT 5`,
      [q.user.customerId, today]
    );
    if (overdue.length) {
      items.push({
        id: `cl-overdue-${overdue.length}-${overdue[0].id}`,
        severity: 'danger',
        title: `Tienes ${overdue.length} cuota${overdue.length === 1 ? '' : 's'} vencida${overdue.length === 1 ? '' : 's'}`,
        detail: `Vencimiento más antiguo: ${overdue[0].dueDate}. Revisa tu estado de cuenta.`,
        href: '/estado-cuenta',
      });
    } else {
      items.push({
        id: 'cl-ok',
        severity: 'success',
        title: 'Tu crédito está al día',
        detail: 'No registras cuotas vencidas a la fecha.',
        href: '/estado-cuenta',
      });
    }
  }

  const unreadCount = items.filter(i => i.severity === 'danger' || i.severity === 'warning').length;
  s.json({ unreadCount, items });
}));

r.get('/platform/stores', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const { rows } = await db.query(
    `SELECT s.id, s.nombre_comercial, s.giro, s.tipo_documento, s.documento,
       s.owner_dni, s.owner_name, s.telefono, s.direccion, s.contact_email, s.status, u.email, u.active,
       COUNT(DISTINCT c.id) AS clientes
     FROM stores s
     LEFT JOIN users u ON u.store_id = s.id AND u.role = 'ADMIN'
     LEFT JOIN customers c ON c.store_id = s.id
     GROUP BY s.id, s.nombre_comercial, s.giro, s.tipo_documento, s.documento, s.owner_dni, s.owner_name, s.telefono, s.direccion, s.contact_email, s.status, u.email, u.active
     ORDER BY CASE WHEN s.status = 'PENDING' THEN 0 ELSE 1 END, s.nombre_comercial`
  );
  s.json(rows);
}));

r.post('/platform/stores', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const result = await createStoreAccount(q.body, 'ACTIVE');
  s.status(201).json({
    id: result.storeId,
    userId: result.userId,
    tipoDocumento: result.doc.tipo,
    documento: result.doc.numero,
    nombre: result.nombre,
    giro: result.giro,
    email: result.email,
    status: 'ACTIVE',
  });
}));

r.post('/platform/stores/:id/approve', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const storeId = id(q.params.id);
  const { rows } = await db.query('SELECT id, nombre_comercial, status FROM stores WHERE id = $1', [storeId]);
  const store = rows[0];
  if (!store) throw new V.HttpError(404, 'Comercio no encontrado');
  await db.tx(async c => {
    await c.query(`UPDATE stores SET status = 'ACTIVE' WHERE id = $1`, [storeId]);
    await c.query(`UPDATE users SET active = TRUE WHERE store_id = $1 AND role = 'ADMIN'`, [storeId]);
  });
  s.json({ ok: true, id: storeId, nombre: store.nombre_comercial, status: 'ACTIVE' });
}));

r.post('/platform/stores/:id/deny', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const storeId = id(q.params.id);
  const { rows } = await db.query('SELECT id, nombre_comercial, status FROM stores WHERE id = $1', [storeId]);
  const store = rows[0];
  if (!store) throw new V.HttpError(404, 'Solicitud no encontrada');
  if (store.status !== 'PENDING') {
    throw new V.HttpError(409, 'Solo se pueden denegar solicitudes en estado pendiente');
  }
  await db.tx(async c => {
    await c.query('DELETE FROM password_tokens WHERE user_id IN (SELECT id FROM users WHERE store_id = $1)', [storeId]);
    await c.query('DELETE FROM customers WHERE store_id = $1', [storeId]);
    await c.query('DELETE FROM products WHERE store_id = $1', [storeId]);
    await c.query('DELETE FROM users WHERE store_id = $1', [storeId]);
    await c.query('DELETE FROM stores WHERE id = $1', [storeId]);
  });
  s.json({ ok: true, id: storeId, nombre: store.nombre_comercial });
}));

r.post('/platform/stores/:id/assume', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const storeId = id(q.params.id);
  const { rows } = await db.query(
    `SELECT s.tipo_documento, s.status, u.id FROM stores s
     JOIN users u ON u.store_id = s.id AND u.role = 'ADMIN' WHERE s.id = $1`,
    [storeId]
  );
  const account = rows[0];
  if (!account) throw new V.HttpError(404, 'Negocio sin cuenta de acceso');
  if (account.status === 'PENDING') throw new V.HttpError(409, 'Aprueba primero esta solicitud antes de abrir su panel');
  const token = jwt.sign({
    id: q.user.id, storeAdminId: account.id, storeId, role: 'ADMIN', platformAdmin: true, tipoDocumento: account.tipo_documento,
  }, config.jwtSecret, { expiresIn: '1h', algorithm: 'HS256' });
  s.json({ token, role: 'ADMIN', storeId, tipoDocumento: account.tipo_documento, platformAdmin: true });
}));

r.get('/platform/accounts', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const { rows } = await db.query(
    `SELECT u.id, u.store_id, s.id AS "storeId", c.id AS "customerId",
       COALESCE(c.nombre, s.nombre_comercial) AS nombre, s.nombre_comercial AS comercio,
       CASE WHEN u.role = 'CLIENTE' THEN 'DNI' ELSE s.tipo_documento END AS tipo_documento,
       CASE WHEN u.role = 'CLIENTE' THEN c.dni ELSE s.documento END AS documento,
       s.owner_dni, s.owner_name, s.giro, s.contact_email,
       CASE WHEN u.role = 'CLIENTE' THEN COALESCE(NULLIF(c.email, ''), u.email) ELSE u.email END AS email,
       u.role, u.active, s.status AS comercio_estado,
       (u.password_hash IS NOT NULL) AS "accesoActivo",
       CASE WHEN u.role = 'CLIENTE' THEN c.telefono ELSE s.telefono END AS telefono,
       CASE WHEN u.role = 'CLIENTE' THEN c.direccion ELSE s.direccion END AS direccion,
       c.lmc, c.moneda, c.dia_corte, c.dia_pago,
       c.tipo_tasa, c.capitalizacion, c.tasa, c.tipo_tasa_mora, c.tasa_mora, c.plazo_max,
       COALESCE(c_used.capital_usado, 0) AS "creditoUsado",
       CASE WHEN c.id IS NOT NULL THEN GREATEST(c.lmc - COALESCE(c_used.capital_usado, 0), 0) ELSE NULL END AS disponible,
       (SELECT COUNT(*) FROM customers cc WHERE cc.store_id = s.id) AS clientes,
       (SELECT COUNT(*) FROM products pp WHERE pp.store_id = s.id) AS productos,
       CASE WHEN u.role = 'CLIENTE'
         THEN (SELECT COUNT(*) FROM sales sa WHERE sa.customer_id = c.id)
         ELSE (SELECT COUNT(*) FROM sales sa WHERE sa.store_id = s.id)
       END AS ventas,
       CASE WHEN u.role = 'CLIENTE'
         THEN (SELECT COUNT(*) FROM payments py WHERE py.customer_id = c.id)
         ELSE (SELECT COUNT(*) FROM payments py JOIN customers cc2 ON cc2.id = py.customer_id WHERE cc2.store_id = s.id)
       END AS pagos
     FROM users u
     JOIN stores s ON s.id = u.store_id
     LEFT JOIN customers c ON c.user_id = u.id
     LEFT JOIN (
       SELECT sa.customer_id, SUM(i.capital - i.paid_capital) AS capital_usado
       FROM sales sa JOIN installments i ON i.sale_id = sa.id
       GROUP BY sa.customer_id
     ) c_used ON c_used.customer_id = c.id
     ORDER BY CASE WHEN s.status = 'PENDING' AND u.role = 'ADMIN' THEN 0 ELSE 1 END, s.nombre_comercial, COALESCE(c.nombre, s.nombre_comercial)`
  );
  s.json(rows);
}));

r.get('/platform/stats', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const today = V.today();

  const { rows: sumRows } = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM stores) AS "comerciosTotal",
       (SELECT COUNT(*) FROM stores WHERE status = 'ACTIVE') AS "comerciosActivos",
       (SELECT COUNT(*) FROM stores WHERE status = 'PENDING') AS "comerciosPendientes",
       (SELECT COUNT(*) FROM stores WHERE status = 'DISABLED') AS "comerciosDesactivados",
       (SELECT COUNT(*) FROM stores WHERE tipo_documento = 'RUC') AS "comerciosRuc",
       (SELECT COUNT(*) FROM stores WHERE tipo_documento = 'DNI') AS "comerciosDni",
       (SELECT COUNT(*) FROM customers) AS "clientesTotal",
       (SELECT COUNT(*) FROM customers WHERE activo = TRUE) AS "clientesActivos",
       (SELECT COUNT(*) FROM users WHERE role = 'CLIENTE' AND password_hash IS NOT NULL) AS "clientesConAcceso",
       (SELECT COUNT(*) FROM users WHERE role = 'CLIENTE' AND password_hash IS NULL) AS "clientesSinClave",
       (SELECT COUNT(*) FROM products) AS "productosTotal",
       (SELECT COUNT(*) FROM sales) AS "ventasTotal",
       (SELECT COUNT(*) FROM payments) AS "pagosTotal"`
  );

  const { rows: portfolio } = await db.query(
    `SELECT c.moneda,
       COUNT(DISTINCT c.id) AS clientes,
       COALESCE(SUM(c.lmc), 0) AS "lmcTotal",
       COALESCE((
         SELECT SUM(GREATEST(i.capital - i.paid_capital, 0))
         FROM installments i JOIN sales sa ON sa.id = i.sale_id JOIN customers c2 ON c2.id = sa.customer_id
         WHERE c2.moneda = c.moneda
       ), 0) AS "capitalPendiente",
       COALESCE((
         SELECT SUM(GREATEST(i.interes - i.paid_interes, 0))
         FROM installments i JOIN sales sa ON sa.id = i.sale_id JOIN customers c2 ON c2.id = sa.customer_id
         WHERE c2.moneda = c.moneda
       ), 0) AS "interesPendiente",
       COALESCE((
         SELECT COUNT(*)
         FROM installments i JOIN sales sa ON sa.id = i.sale_id JOIN customers c2 ON c2.id = sa.customer_id
         WHERE c2.moneda = c.moneda AND (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
       ), 0) AS "cuotasPendientes",
       COALESCE((
         SELECT COUNT(*)
         FROM installments i JOIN sales sa ON sa.id = i.sale_id JOIN customers c2 ON c2.id = sa.customer_id
         WHERE c2.moneda = c.moneda
           AND (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
           AND i.due_date < $1
       ), 0) AS "cuotasVencidas",
       COALESCE((
         SELECT SUM(GREATEST(i.capital - i.paid_capital, 0) + GREATEST(i.interes - i.paid_interes, 0))
         FROM installments i JOIN sales sa ON sa.id = i.sale_id JOIN customers c2 ON c2.id = sa.customer_id
         WHERE c2.moneda = c.moneda
           AND (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
           AND i.due_date < $1
       ), 0) AS "montoVencido",
       COALESCE((
         SELECT SUM(sa.monto)
         FROM sales sa JOIN customers c2 ON c2.id = sa.customer_id
         WHERE c2.moneda = c.moneda
       ), 0) AS "totalVentas",
       COALESCE((
         SELECT SUM(py.monto)
         FROM payments py JOIN customers c2 ON c2.id = py.customer_id
         WHERE c2.moneda = c.moneda
       ), 0) AS "totalPagado"
     FROM customers c
     GROUP BY c.moneda
     ORDER BY c.moneda`,
    [today]
  );

  const { rows: byGiro } = await db.query(
    `SELECT st.giro,
       COUNT(DISTINCT st.id) AS comercios,
       COUNT(DISTINCT c.id) AS clientes,
       COUNT(DISTINCT sa.id) AS ventas
     FROM stores st
     LEFT JOIN customers c ON c.store_id = st.id
     LEFT JOIN sales sa ON sa.store_id = st.id
     GROUP BY st.giro
     ORDER BY comercios DESC, clientes DESC, st.giro ASC`
  );

  const { rows: topStores } = await db.query(
    `SELECT st.id, st.nombre_comercial AS nombre, st.giro, st.tipo_documento AS "tipoDocumento",
       st.documento, st.status,
       (SELECT COUNT(*) FROM customers c WHERE c.store_id = st.id) AS clientes,
       (SELECT COUNT(*) FROM products p WHERE p.store_id = st.id) AS productos,
       (SELECT COUNT(*) FROM sales sa WHERE sa.store_id = st.id) AS ventas,
       (SELECT COUNT(*) FROM payments py JOIN customers c2 ON c2.id = py.customer_id WHERE c2.store_id = st.id) AS pagos
     FROM stores st
     ORDER BY clientes DESC, ventas DESC, st.nombre_comercial ASC
     LIMIT 10`
  );

  const { rows: overdueItems } = await db.query(
    `SELECT i.id AS "installmentId", sa.id AS "saleId", i.n AS cuota, i.due_date AS "dueDate",
       ($1::date - i.due_date) AS "diasAtraso",
       GREATEST(i.capital - i.paid_capital, 0) AS "saldoCapital",
       GREATEST(i.interes - i.paid_interes, 0) AS "saldoInteres",
       c.nombre AS cliente, c.dni, c.moneda,
       st.nombre_comercial AS comercio, st.id AS "storeId"
     FROM installments i
     JOIN sales sa ON sa.id = i.sale_id
     JOIN customers c ON c.id = sa.customer_id
     JOIN stores st ON st.id = sa.store_id
     WHERE (i.capital - i.paid_capital > 0.005 OR i.interes - i.paid_interes > 0.005)
       AND i.due_date < $1
     ORDER BY i.due_date ASC
     LIMIT 20`,
    [today]
  );

  const { rows: pendingAccessClients } = await db.query(
    `SELECT c.id, c.nombre, c.dni, c.moneda, c.lmc, st.nombre_comercial AS comercio, st.id AS "storeId"
     FROM customers c
     JOIN users u ON u.id = c.user_id
     JOIN stores st ON st.id = c.store_id
     WHERE u.role = 'CLIENTE' AND u.active = TRUE AND st.status = 'ACTIVE' AND u.password_hash IS NULL
     ORDER BY st.nombre_comercial, c.nombre
     LIMIT 20`
  );

  const { rows: recentSales } = await db.query(
    `SELECT sa.id, sa.fecha_compra AS "fechaCompra", sa.cantidad, sa.monto, sa.plazo,
       c.nombre AS cliente, c.moneda, st.nombre_comercial AS comercio, p.nombre AS producto
     FROM sales sa
     JOIN customers c ON c.id = sa.customer_id
     JOIN stores st ON st.id = sa.store_id
     JOIN products p ON p.id = sa.product_id
     ORDER BY sa.id DESC
     LIMIT 15`
  );

  s.json({
    fechaReferencia: today,
    summary: sumRows[0],
    portfolio,
    byGiro,
    topStores,
    overdueItems,
    pendingAccessClients,
    recentSales,
  });
}));

r.patch('/platform/accounts/:id', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const accountId = id(q.params.id);
  const b = q.body || {};
  if (typeof b.active !== 'boolean') throw V.bad('active debe ser verdadero o falso');
  if (b.role !== undefined) throw V.bad('El rol de la cuenta no se puede cambiar desde este endpoint');
  const result = await db.query(
    `UPDATE users SET active = $1 WHERE id = $2 AND role IN ('ADMIN', 'CLIENTE') RETURNING store_id, role`,
    [b.active, accountId]
  );
  if (!result.rowCount) throw new V.HttpError(404, 'Cuenta no encontrada');
  const account = result.rows[0];
  if (account.role === 'ADMIN') {
    await db.query('UPDATE stores SET status = $1 WHERE id = $2', [b.active ? 'ACTIVE' : 'DISABLED', account.store_id]);
  }
  s.json({ ok: true, active: b.active, role: account.role });
}));

r.patch('/platform/stores/:id', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const storeId = id(q.params.id);
  const b = q.body || {};
  const { rows: storeRows } = await db.query('SELECT id, tipo_documento, documento, owner_dni, status FROM stores WHERE id = $1', [storeId]);
  const store = storeRows[0];
  if (!store) throw new V.HttpError(404, 'Comercio no encontrado');
  const status = b.status === undefined ? store.status : V.oneOf(b.status, 'estado', ['PENDING', 'ACTIVE', 'DISABLED']);
  let doc = { tipo: store.tipo_documento, numero: store.documento };
  if (b.tipoDocumento !== undefined || b.documento !== undefined) {
    if (b.tipoDocumento === undefined || b.documento === undefined) throw V.bad('Envía tipoDocumento y documento juntos');
    doc = {
      tipo: V.oneOf(b.tipoDocumento, 'tipo de documento', ['DNI', 'RUC']),
      numero: V.str(b.documento, 'documento', {
        re: b.tipoDocumento === 'RUC' ? /^\d{11}$/ : /^\d{8}$/,
        msg: `${b.tipoDocumento} debe tener ${b.tipoDocumento === 'RUC' ? 11 : 8} dígitos`,
      }),
    };
  }
  const { rows: reservedRows } = await db.query(
    'SELECT id FROM platform_admins WHERE tipo_documento = $1 AND documento = $2',
    [doc.tipo, doc.numero]
  );
  if (reservedRows[0]) throw new V.HttpError(409, 'El documento está reservado para el administrador global');
  const ownerDni = doc.tipo === 'DNI' ? doc.numero : store.tipo_documento === 'DNI' ? store.documento : store.owner_dni;
  await db.query(
    'UPDATE stores SET tipo_documento = $1, documento = $2, owner_dni = $3, ruc = $4, status = $5 WHERE id = $6',
    [doc.tipo, doc.numero, ownerDni, doc.tipo === 'RUC' ? doc.numero : null, status, storeId]
  );
  s.json({ id: storeId, tipoDocumento: doc.tipo, documento: doc.numero, status });
}));

r.delete('/platform/stores/:id', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const storeId = id(q.params.id);
  const { rows: actRows } = await db.query(
    `SELECT
       EXISTS(SELECT 1 FROM sales WHERE store_id = $1) AS sales,
       EXISTS(SELECT 1 FROM payments p JOIN customers c ON c.id = p.customer_id WHERE c.store_id = $1) AS payments`,
    [storeId]
  );
  const activity = actRows[0];
  if (activity.sales || activity.payments) {
    throw new V.HttpError(409, 'El negocio tiene movimientos financieros; desactívalo para conservar el historial');
  }
  await db.tx(async c => {
    await c.query('DELETE FROM password_tokens WHERE user_id IN (SELECT id FROM users WHERE store_id = $1)', [storeId]);
    await c.query('DELETE FROM customers WHERE store_id = $1', [storeId]);
    await c.query('DELETE FROM products WHERE store_id = $1', [storeId]);
    await c.query('DELETE FROM users WHERE store_id = $1', [storeId]);
    const result = await c.query('DELETE FROM stores WHERE id = $1', [storeId]);
    if (!result.rowCount) throw new V.HttpError(404, 'Negocio no encontrado');
  });
  s.json({ ok: true });
}));

r.delete('/platform/accounts/:id', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const accountId = id(q.params.id);
  const { rows: accRows } = await db.query(
    `SELECT id, store_id, role FROM users WHERE id = $1 AND role IN ('ADMIN', 'CLIENTE')`,
    [accountId]
  );
  const account = accRows[0];
  if (!account) throw new V.HttpError(404, 'Cuenta no encontrada');
  if (account.role === 'CLIENTE') {
    const { rows: actRows } = await db.query(
      `SELECT
         EXISTS(SELECT 1 FROM sales WHERE customer_id IN (SELECT id FROM customers WHERE user_id = $1)) AS sales,
         EXISTS(SELECT 1 FROM payments WHERE customer_id IN (SELECT id FROM customers WHERE user_id = $1)) AS payments`,
      [accountId]
    );
    const activity = actRows[0];
    if (activity.sales || activity.payments) {
      throw new V.HttpError(409, 'La cuenta tiene movimientos financieros; desactívala para conservar el historial');
    }
    await db.tx(async c => {
      await c.query('DELETE FROM password_tokens WHERE user_id = $1', [accountId]);
      await c.query('DELETE FROM customers WHERE user_id = $1', [accountId]);
      await c.query('DELETE FROM users WHERE id = $1', [accountId]);
    });
  } else {
    const { rows: actRows } = await db.query(
      `SELECT
         EXISTS(SELECT 1 FROM sales WHERE store_id = $1) AS sales,
         EXISTS(SELECT 1 FROM payments p JOIN customers c ON c.id = p.customer_id WHERE c.store_id = $1) AS payments`,
      [account.store_id]
    );
    const activity = actRows[0];
    if (activity.sales || activity.payments) {
      throw new V.HttpError(409, 'El negocio tiene movimientos financieros; desactiva la cuenta para conservar el historial');
    }
    await db.tx(async c => {
      await c.query('DELETE FROM password_tokens WHERE user_id IN (SELECT id FROM users WHERE store_id = $1)', [account.store_id]);
      await c.query('DELETE FROM customers WHERE store_id = $1', [account.store_id]);
      await c.query('DELETE FROM products WHERE store_id = $1', [account.store_id]);
      await c.query('DELETE FROM users WHERE store_id = $1', [account.store_id]);
      await c.query('DELETE FROM stores WHERE id = $1', [account.store_id]);
    });
  }
  s.json({ ok: true });
}));

r.post('/customers', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  const dni = V.str(b.dni, 'DNI', { re: /^\d{8}$/, msg: 'DNI debe tener 8 dígitos' });
  const nombre = V.str(b.nombre, 'nombre');
  const lmc = V.num(b.lmc, 'LMC', { min: 0.01, max: 10000 });
  const corte = V.num(b.diaCorte, 'día de corte', { min: 1, max: 30, int: true });
  const pago = V.num(b.diaPago, 'día de pago', { min: corte, max: 30, int: true });
  const tipo = V.oneOf(b.tipoTasa, 'tipo de tasa', ['TEA', 'TNA']);
  const tasa = V.num(b.tasa, 'tasa pactada', { min: 0.0001, max: 114.13 });
  const mora = V.num(b.tasaMora, 'tasa moratoria', { min: 0, max: 15 });
  const moneda = V.oneOf(b.moneda ?? 'PEN', 'moneda', ['PEN', 'USD']);
  const plazo = V.num(b.plazoMax, 'plazo máximo', { min: 1, max: 60, int: true });
  const tipoMora = V.oneOf(b.tipoTasaMora ?? 'TEA', 'tipo de tasa moratoria', ['TEA', 'TNA']);
  const cap = V.num(b.capitalizacion ?? 1, 'capitalización', { min: 1, max: 30, int: true });
  if (![1, 15, 30].includes(cap)) throw V.bad('La capitalización debe ser diaria (1), quincenal (15) o mensual (30)');

  const opt = (v, name, max, re, msg) => (v === undefined || v === null || String(v).trim() === '') ? null : V.str(v, name, { max, ...(re ? { re, msg } : {}) });
  const telefono = opt(b.telefono, 'teléfono', 15, /^[0-9+ ]{6,15}$/, 'Teléfono no válido');
  const direccion = opt(b.direccion, 'dirección', 160);
  const correo = opt(b.email, 'correo', 120, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Correo no válido');

  const { rows: existRows } = await db.query('SELECT id FROM customers WHERE store_id = $1 AND dni = $2', [q.user.storeId, dni]);
  if (existRows[0]) throw new V.HttpError(409, 'Ya existe un cliente de esta tienda con ese DNI');

  const out = await db.tx(async c => {
    const userEmail = await buildClientUserEmail(c, nombre, correo, q.user.storeId);
    const { rows: uRows } = await c.query(
      `INSERT INTO users (store_id, email, password_hash, role) VALUES ($1, $2, NULL, 'CLIENTE') RETURNING id`,
      [q.user.storeId, userEmail]
    );
    const userId = uRows[0].id;
    const { rows: kRows } = await c.query(
      `INSERT INTO customers (store_id, user_id, nombre, dni, telefono, direccion, email, lmc, dia_corte, dia_pago, tipo_tasa, capitalizacion, tasa, tipo_tasa_mora, tasa_mora, moneda, plazo_max)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [q.user.storeId, userId, nombre, dni, telefono, direccion, correo, lmc, corte, pago, tipo, cap, tasa, tipoMora, mora, moneda, plazo]
    );
    return { id: kRows[0].id, setupToken: await issue(c, userId) };
  });
  s.status(201).json(out);
}));

r.post('/customers/:id/reset-token', ADMIN, wrap(async (q, s) => {
  const { rows } = await db.query('SELECT user_id FROM customers WHERE id = $1 AND store_id = $2', [id(q.params.id), q.user.storeId]);
  const c = rows[0];
  if (!c) throw new V.HttpError(404, 'Cliente no encontrado');
  s.json({ setupToken: await db.tx(cn => issue(cn, c.user_id)) });
}));

r.patch('/customers/:id/estado', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  if (typeof b.activo !== 'boolean') throw V.bad('activo debe ser verdadero o falso');
  const { rows } = await db.query('SELECT id, user_id FROM customers WHERE id = $1 AND store_id = $2', [id(q.params.id), q.user.storeId]);
  const c = rows[0];
  if (!c) throw new V.HttpError(404, 'Cliente no encontrado');
  await db.tx(async cn => {
    await cn.query('UPDATE customers SET activo = $1 WHERE id = $2', [b.activo, c.id]);
    if (c.user_id) await cn.query('UPDATE users SET active = $1 WHERE id = $2', [b.activo, c.user_id]);
  });
  s.json({ id: c.id, activo: b.activo });
}));

r.delete('/customers/:id', ADMIN, wrap(async (q, s) => {
  const { rows } = await db.query('SELECT id, user_id FROM customers WHERE id = $1 AND store_id = $2', [id(q.params.id), q.user.storeId]);
  const c = rows[0];
  if (!c) throw new V.HttpError(404, 'Cliente no encontrado');
  const { rows: usedRows } = await db.query(
    'SELECT EXISTS(SELECT 1 FROM sales WHERE customer_id = $1) AS v, EXISTS(SELECT 1 FROM payments WHERE customer_id = $1) AS p',
    [c.id]
  );
  const used = usedRows[0];
  if (used.v || used.p) throw new V.HttpError(409, 'El cliente tiene compras o pagos; dalo de baja para conservar su historial');
  await db.tx(async cn => {
    await cn.query('DELETE FROM customers WHERE id = $1', [c.id]);
    if (c.user_id) {
      await cn.query('DELETE FROM password_tokens WHERE user_id = $1', [c.user_id]);
      await cn.query('DELETE FROM users WHERE id = $1', [c.user_id]);
    }
  });
  s.json({ ok: true });
}));

r.get('/customers', ADMIN, wrap(async (q, s) => {
  const { rows } = await db.query(
    `SELECT c.id, c.nombre, c.dni, c.telefono, c.direccion, c.email, c.activo, c.lmc, c.dia_corte, c.dia_pago,
       c.tipo_tasa, c.capitalizacion, c.tasa, c.tipo_tasa_mora, c.tasa_mora, c.moneda, c.plazo_max,
       COALESCE(used.capital_usado, 0) AS "creditoUsado",
       GREATEST(c.lmc - COALESCE(used.capital_usado, 0), 0) AS disponible,
       (u.password_hash IS NOT NULL) AS "accesoActivo"
     FROM customers c
     JOIN users u ON u.id = c.user_id
     LEFT JOIN (
       SELECT sa.customer_id, SUM(i.capital - i.paid_capital) AS capital_usado
       FROM sales sa JOIN installments i ON i.sale_id = sa.id
       GROUP BY sa.customer_id
     ) used ON used.customer_id = c.id
     WHERE c.store_id = $1
     ORDER BY c.nombre`,
    [q.user.storeId]
  );
  s.json(rows);
}));

r.post('/products', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  const contado = V.num(b.precioContado, 'precio al contado', { min: 0.01, max: 1e6 });
  const lista = V.num(b.precioLista, 'precio de lista', { min: contado, max: 1e6 });
  const img = b.imagenUrl ? V.str(b.imagenUrl, 'imagen', { max: 255, re: /^https?:\/\//, msg: 'La imagen debe ser una URL http(s)' }) : null;
  const fin = b.finMes ?? true;
  const cuo = b.cuotas ?? true;
  if (typeof fin !== 'boolean' || typeof cuo !== 'boolean' || !(fin || cuo)) throw V.bad('Debe permitir al menos una modalidad');
  const opt = (v, name, max) => (v === undefined || v === null || String(v).trim() === '') ? null : V.str(v, name, { max });
  const unidad = V.oneOf(b.unidadMedida ?? 'unidad', 'unidad de medida', UNIDADES);
  const moneda = V.oneOf(b.moneda ?? 'PEN', 'moneda', ['PEN', 'USD']);
  const { rows } = await db.query(
    `INSERT INTO products (store_id, nombre, descripcion, marca, proveedor, unidad_medida, imagen_url, moneda, precio_contado, precio_lista, permite_fin_mes, permite_cuotas)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [q.user.storeId, V.str(b.nombre, 'nombre', { max: 120 }), opt(b.descripcion, 'descripción', 255), opt(b.marca, 'marca', 80), opt(b.proveedor, 'proveedor', 120), unidad, img, moneda, contado, lista, fin, cuo]
  );
  s.status(201).json({ id: rows[0].id });
}));

r.patch('/products/:id/estado', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  if (typeof b.activo !== 'boolean') throw V.bad('activo debe ser verdadero o falso');
  const result = await db.query('UPDATE products SET activo = $1 WHERE id = $2 AND store_id = $3', [b.activo, id(q.params.id), q.user.storeId]);
  if (!result.rowCount) throw new V.HttpError(404, 'Producto no encontrado');
  s.json({ id: Number(q.params.id), activo: b.activo });
}));

r.delete('/products/:id', ADMIN, wrap(async (q, s) => {
  const pid = id(q.params.id);
  const { rows: pRows } = await db.query('SELECT id FROM products WHERE id = $1 AND store_id = $2', [pid, q.user.storeId]);
  if (!pRows[0]) throw new V.HttpError(404, 'Producto no encontrado');
  const { rows: usedRows } = await db.query('SELECT EXISTS(SELECT 1 FROM sales WHERE product_id = $1) AS v', [pid]);
  if (usedRows[0].v) throw new V.HttpError(409, 'El producto tiene ventas registradas; dalo de baja para conservar el historial');
  await db.query('DELETE FROM products WHERE id = $1', [pid]);
  s.json({ ok: true });
}));

r.get('/products', auth(['ADMIN', 'CLIENTE']), wrap(async (q, s) => {
  const { rows } = await db.query('SELECT * FROM products WHERE store_id = $1 ORDER BY id', [q.user.storeId]);
  s.json(rows);
}));

r.get('/sales/recent', ADMIN, wrap(async (q, s) => {
  const limit = q.query.limit === undefined ? 8 : V.num(q.query.limit, 'límite', { min: 1, max: 30, int: true });
  const { rows } = await db.query(
    `SELECT sa.id, sa.fecha_compra AS "fechaCompra", sa.cantidad, sa.monto, sa.plazo,
       sa.fecha_pago_pactada AS "fechaPagoPactada", c.nombre AS cliente, c.moneda, p.nombre AS producto
     FROM sales sa
     JOIN customers c ON c.id = sa.customer_id
     JOIN products p ON p.id = sa.product_id
     WHERE sa.store_id = $1
     ORDER BY sa.id DESC
     LIMIT $2`,
    [q.user.storeId, limit]
  );
  s.json(rows);
}));

r.post('/sales/preview', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  const sale = {
    customerId: id(b.customerId, 'customerId'),
    productId: id(b.productId, 'productId'),
    fechaCompra: V.date(b.fechaCompra, 'fecha de compra'),
    plazo: V.num(b.plazo, 'plazo', { min: 1, max: 60, int: true }),
    cantidad: V.num(b.cantidad ?? 1, 'cantidad', { min: 1, max: 9999, int: true }),
  };
  s.json(await svc.cotizarVenta(q.user.storeId, sale));
}));

r.post('/sales', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  const v = {
    customerId: id(b.customerId, 'customerId'),
    productId: id(b.productId, 'productId'),
    fechaCompra: V.date(b.fechaCompra, 'fecha de compra'),
    plazo: V.num(b.plazo, 'plazo', { min: 1, max: 60, int: true }),
    cantidad: V.num(b.cantidad ?? 1, 'cantidad', { min: 1, max: 9999, int: true }),
  };
  if (v.fechaCompra > V.today()) throw V.bad('La fecha de compra no puede ser posterior a hoy');
  s.status(201).json(await svc.registrarVenta(q.user.storeId, v));
}));

r.post('/payments', ADMIN, wrap(async (q, s) => {
  const b = q.body || {};
  const v = {
    customerId: id(b.customerId, 'customerId'),
    fecha: V.date(b.fecha, 'fecha de pago'),
    monto: V.num(b.monto, 'monto', { min: 0.01, max: 1e6 }),
  };
  if (v.fecha > V.today()) throw V.bad('La fecha de pago no puede ser posterior a hoy');
  s.status(201).json(await svc.registrarPago(q.user.storeId, v));
}));

r.get('/statement/:customerId', auth(['ADMIN', 'CLIENTE']), wrap(async (q, s) => {
  const fecha = q.query.fecha === undefined ? V.today() : V.date(q.query.fecha, 'fecha');
  const pago = q.query.pago === undefined ? 0 : V.num(q.query.pago, 'pago', { min: 0, max: 1e6 });
  let cid;
  if (q.user.role === 'CLIENTE') {
    cid = q.user.customerId;
    if (q.params.customerId !== 'me' && String(q.params.customerId) !== String(cid)) {
      throw new V.HttpError(403, 'No autorizado');
    }
  } else {
    cid = id(q.params.customerId, 'customerId');
  }
  s.json(await svc.estadoCuenta(q.user.storeId, cid, fecha, pago));
}));

module.exports = r;

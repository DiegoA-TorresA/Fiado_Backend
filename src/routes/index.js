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
    `SELECT u.email, s.nombre_comercial, s.tipo_documento, s.documento, s.giro, s.owner_dni
     FROM users u JOIN stores s ON s.id = u.store_id WHERE u.id = $1 AND s.id = $2`,
    [q.user.id, q.user.storeId]
  );
  const u = rows[0];
  s.json({
    role: q.user.role, storeId: q.user.storeId, customerId: q.user.customerId,
    email: u.email, comercio: u.nombre_comercial, giro: u.giro, ownerDni: u.owner_dni,
    tipoDocumento: u.tipo_documento, documento: u.documento,
  });
}));

r.get('/platform/stores', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const { rows } = await db.query(
    `SELECT s.id, s.nombre_comercial, s.giro, s.tipo_documento, s.documento,
       s.owner_dni, s.contact_email, s.status, u.email, u.active, COUNT(DISTINCT c.id) AS clientes
     FROM stores s
     LEFT JOIN users u ON u.store_id = s.id AND u.role = 'ADMIN'
     LEFT JOIN customers c ON c.store_id = s.id
     GROUP BY s.id, s.nombre_comercial, s.giro, s.tipo_documento, s.documento, s.owner_dni, s.contact_email, s.status, u.email, u.active
     ORDER BY s.nombre_comercial`
  );
  s.json(rows);
}));

r.post('/platform/stores', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const result = await createStoreAccount(q.body);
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

r.post('/platform/stores/:id/assume', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const storeId = id(q.params.id);
  const { rows } = await db.query(
    `SELECT s.tipo_documento, u.id FROM stores s
     JOIN users u ON u.store_id = s.id AND u.role = 'ADMIN' WHERE s.id = $1`,
    [storeId]
  );
  const account = rows[0];
  if (!account) throw new V.HttpError(404, 'Negocio sin cuenta de acceso');
  const token = jwt.sign({
    id: q.user.id, storeAdminId: account.id, storeId, role: 'ADMIN', platformAdmin: true, tipoDocumento: account.tipo_documento,
  }, config.jwtSecret, { expiresIn: '1h', algorithm: 'HS256' });
  s.json({ token, role: 'ADMIN', storeId, tipoDocumento: account.tipo_documento, platformAdmin: true });
}));

r.get('/platform/accounts', auth(['SUPERADMIN']), wrap(async (q, s) => {
  const { rows } = await db.query(
    `SELECT u.id, u.store_id, s.id AS "storeId",
       COALESCE(c.nombre, s.nombre_comercial) AS nombre, s.nombre_comercial AS comercio,
       CASE WHEN u.role = 'CLIENTE' THEN 'DNI' ELSE s.tipo_documento END AS tipo_documento,
       CASE WHEN u.role = 'CLIENTE' THEN c.dni ELSE s.documento END AS documento,
       s.owner_dni, s.giro, u.email, u.role, u.active, s.status AS comercio_estado,
       (u.password_hash IS NOT NULL) AS "accesoActivo",
       (SELECT COUNT(*) FROM customers customer_count WHERE customer_count.store_id = s.id) AS clientes
     FROM users u
     JOIN stores s ON s.id = u.store_id
     LEFT JOIN customers c ON c.user_id = u.id
     ORDER BY s.nombre_comercial`
  );
  s.json(rows);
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
    const { rows: uRows } = await c.query(
      `INSERT INTO users (store_id, email, password_hash, role) VALUES ($1, $2, NULL, 'CLIENTE') RETURNING id`,
      [q.user.storeId, `${dni}.${q.user.storeId}@cliente.local`]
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

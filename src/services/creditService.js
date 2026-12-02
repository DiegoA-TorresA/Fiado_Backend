const D = require('decimal.js');
const db = require('../db');
const F = require('./finance');
const { HttpError, today } = require('../validate');

const fmtRate7 = rate => rate.times(100).toDecimalPlaces(7, D.ROUND_HALF_UP).toFixed(7);
const currencySymbol = moneda => (moneda === 'USD' ? 'USD' : 'S/');

const sel = `SELECT i.id, i.sale_id, i.n, i.due_date AS due, i.capital, i.interes,
  i.paid_mora, i.paid_interes, i.paid_capital,
  s.fecha_compra AS "fechaCompra", s.fecha_pago_pactada AS "fechaPagoPactada",
  s.monto AS "montoVenta", s.cantidad, s.plazo AS "plazoTotal", p.nombre AS producto
  FROM installments i
  JOIN sales s ON s.id = i.sale_id
  JOIN products p ON p.id = s.product_id
  WHERE s.customer_id = $1 AND (i.capital > i.paid_capital OR i.interes > i.paid_interes)
  ORDER BY i.due_date, i.id`;

async function creditoUsado(customerId, conn = db) {
  const { rows } = await conn.query(
    `SELECT COALESCE(SUM(i.capital - i.paid_capital), 0) AS u
     FROM installments i
     JOIN sales s ON s.id = i.sale_id
     WHERE s.customer_id = $1`,
    [customerId]
  );
  return Number(rows[0].u);
}

async function cotizarVenta(storeId, { customerId, productId, fechaCompra, plazo, cantidad = 1 }, conn = db, lock = false) {
  if (fechaCompra > today()) throw new HttpError(400, 'La fecha de compra no puede ser posterior a hoy');
  const { rows: cRows } = await conn.query(
    `SELECT * FROM customers WHERE id = $1 AND store_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [customerId, storeId]
  );
  const { rows: pRows } = await conn.query(
    'SELECT * FROM products WHERE id = $1 AND store_id = $2',
    [productId, storeId]
  );
  const c = cRows[0];
  const p = pRows[0];
  if (!c || !p) throw new HttpError(404, 'Cliente o producto no encontrado');
  if (!c.activo) throw new HttpError(409, 'El cliente está dado de baja; reactívalo para venderle al crédito');
  if (!p.activo) throw new HttpError(409, 'El producto está dado de baja');
  const prodMoneda = p.moneda || 'PEN';
  if (prodMoneda !== c.moneda) {
    throw new HttpError(400, `La moneda del producto (${prodMoneda}) no coincide con la moneda del crédito del cliente (${c.moneda})`);
  }
  if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 9999) throw new HttpError(400, 'La cantidad debe ser un entero entre 1 y 9999');
  if (plazo > c.plazo_max) throw new HttpError(400, `Plazo máximo del cliente: ${c.plazo_max} meses`);
  if ((plazo === 1 && !p.permite_fin_mes) || (plazo > 1 && !p.permite_cuotas)) throw new HttpError(400, 'Modalidad no permitida para este producto');

  const disponible = F.r2(Number(c.lmc) - await creditoUsado(c.id, conn));
  const monto = F.r2(Number(p.precio_lista) * cantidad);
  if (monto > disponible) {
    throw new HttpError(422, `Excede la línea disponible (${currencySymbol(c.moneda)} ${disponible.toFixed(2)})`);
  }

  const capDias = Number(c.capitalizacion) || 1;
  const pagoDate = F.fechaPagoPactada(fechaCompra, c.dia_corte, c.dia_pago);
  const daysToPayment = Math.max(0, F.days360(fechaCompra, pagoDate));
  const rComp = F.rates(c.tipo_tasa, c.tasa, capDias);
  const deudaCapitalizada = plazo > 1
    ? F.r2(new D(monto).times(new D(1).plus(rComp.ted).pow(daysToPayment)))
    : monto;
  const rows = F.buildSchedule({
    monto, compra: fechaCompra, pagoDate, plazo, tipo: c.tipo_tasa, tasa: c.tasa,
    diaPago: c.dia_pago, capDias,
  });

  return {
    customerId: c.id, customerName: c.nombre, currency: c.moneda, line: Number(c.lmc),
    available: disponible, remainingAvailable: F.r2(disponible - monto),
    productId: p.id, productName: p.nombre, unitPrice: Number(p.precio_lista), quantity: cantidad,
    amount: monto, deudaCapitalizada, date: fechaCompra, paymentDate: pagoDate, daysToPayment,
    term: plazo, interest: F.r2(rows.reduce((sum, row) => sum + row.interes, 0)),
    total: F.r2(rows.reduce((sum, row) => sum + row.total, 0)),
    firstPayment: rows[0].total, firstDue: rows[0].due,
    tasas: {
      tipo: c.tipo_tasa, pactada: Number(c.tasa), capitalizacion: capDias,
      teaPct: fmtRate7(rComp.tea), temPct: fmtRate7(rComp.tem), tedPct: fmtRate7(rComp.ted),
    },
    schedule: rows,
  };
}

async function registrarVenta(storeId, { customerId, productId, fechaCompra, plazo, cantidad }) {
  return db.tx(async conn => {
    const quote = await cotizarVenta(storeId, { customerId, productId, fechaCompra, plazo, cantidad }, conn, true);
    const { rows: saleRows } = await conn.query(
      `INSERT INTO sales (store_id, customer_id, product_id, fecha_compra, cantidad, monto, plazo, fecha_pago_pactada)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [storeId, quote.customerId, quote.productId, fechaCompra, cantidad, quote.amount, plazo, quote.paymentDate]
    );
    const saleId = saleRows[0].id;
    for (const r of quote.schedule) {
      await conn.query(
        'INSERT INTO installments (sale_id, n, due_date, capital, interes) VALUES ($1, $2, $3, $4, $5)',
        [saleId, r.n, r.due, r.capital, r.interes]
      );
    }
    return { saleId, ...quote };
  });
}

const opcionesMora = c => ({ tipoMora: c.tipo_tasa_mora || 'TEA', capDias: Number(c.capitalizacion) || 1 });
const sum = (rows, key) => F.r2(rows.reduce((a, x) => a + Number(x[key]), 0));

function liquidarCiclo(c, cuotas, efectiva, pago = 0) {
  const ciclo = F.cicloDePago(efectiva, c.dia_corte, c.dia_pago);
  const det = F.liquidar(cuotas, efectiva, c.tasa_mora, pago, opcionesMora(c));
  const delCiclo = det.filter(row => String(row.due).slice(0, 10) <= ciclo.pago);
  return { ciclo, det, delCiclo, totalCiclo: sum(delCiclo, 'totalExigible') };
}

async function estadoCuenta(storeId, customerId, efectiva, pago = 0) {
  const { rows: cRows } = await db.query('SELECT * FROM customers WHERE id = $1 AND store_id = $2', [customerId, storeId]);
  const c = cRows[0];
  if (!c) throw new HttpError(404, 'Cliente no encontrado');
  const { rows: cuotas } = await db.query(sel, [customerId]);
  const { ciclo, det: base, delCiclo, totalCiclo } = liquidarCiclo(c, cuotas, efectiva, pago);
  const capDias = Number(c.capitalizacion) || 1;
  const rComp = F.rates(c.tipo_tasa, c.tasa, capDias);
  const rMora = F.rates(c.tipo_tasa_mora || 'TEA', c.tasa_mora, capDias);
  const tedMoraPct = fmtRate7(rMora.ted);

  const det = base
    .map(row => ({
      ...row,
      delCiclo: String(row.due).slice(0, 10) <= ciclo.pago,
      // Días comerciales 30/360 entre la fecha de compra y la fecha de vencimiento pactada (coherente con el interés programado)
      diasTranscurridos: Math.max(0, F.days360(row.fechaCompra, row.due)),
      diasGracia: row.plazoTotal > 1 ? Math.max(0, F.days360(row.fechaCompra, row.fechaPagoPactada)) : 0,
      montoCuota: F.r2(Number(row.capital) + Number(row.interes)),
    }))
    .sort((a, b) => String(a.fechaCompra).localeCompare(String(b.fechaCompra)) || a.sale_id - b.sale_id || a.n - b.n);

  const itemsMora = det.filter(row => row.mora > 0).map(row => ({
    concepto: 'Intereses por mora', saleId: row.sale_id, cuota: row.n, producto: row.producto, vencimiento: row.due,
    diasMora: row.diasMora, base: F.r2(Number(row.pendInteres) + Number(row.pendCapital)), mora: row.mora,
    tasa: Number(c.tasa_mora), tipoTasa: c.tipo_tasa_mora || 'TEA', tedMoraPct,
  }));
  const totalRestante = sum(det, 'totalExigible');

  return {
    cliente: { nombre: c.nombre, lmc: Number(c.lmc), moneda: c.moneda, activo: !!c.activo, disponible: F.r2(Number(c.lmc) - await creditoUsado(c.id)) },
    tasas: {
      tipo: c.tipo_tasa, pactada: Number(c.tasa), capitalizacion: capDias,
      teaPct: fmtRate7(rComp.tea), temPct: fmtRate7(rComp.tem), tedPct: fmtRate7(rComp.ted),
      tipoMora: c.tipo_tasa_mora || 'TEA', pactadaMora: Number(c.tasa_mora),
      teaMoraPct: fmtRate7(rMora.tea), tedMoraPct,
    },
    fechaEfectiva: efectiva, vistaPrevia: pago > 0, fechaCorteReporte: ciclo.corte, fechaPagoCiclo: ciclo.pago,
    detalle: det, itemsMora,
    totales: {
      mora: sum(det, 'mora'), interes: sum(det, 'pendInteres'), capital: sum(det, 'pendCapital'),
      deudaExigible: F.r2(sum(delCiclo, 'pendInteres') + sum(delCiclo, 'pendCapital')),
      interesFecha: sum(delCiclo, 'pendInteres'), moraFecha: sum(delCiclo, 'mora'),
      totalFecha: totalCiclo, pendienteFuturo: F.r2(totalRestante - totalCiclo), exigible: totalRestante,
    },
  };
}

async function registrarPago(storeId, { customerId, fecha, monto }) {
  if (fecha > today()) throw new HttpError(400, 'La fecha de pago no puede ser posterior a hoy');
  return db.tx(async conn => {
    const { rows: cRows } = await conn.query('SELECT * FROM customers WHERE id = $1 AND store_id = $2 FOR UPDATE', [customerId, storeId]);
    const c = cRows[0];
    if (!c) throw new HttpError(404, 'Cliente no encontrado');
    const { rows: cuotas } = await conn.query(sel + ' FOR UPDATE OF i', [customerId]);
    const { totalCiclo } = liquidarCiclo(c, cuotas, fecha, 0);
    if (totalCiclo <= 0) throw new HttpError(422, 'No hay deuda por pagar en este ciclo');
    if (Math.abs(monto - totalCiclo) >= 0.005) {
      throw new HttpError(422, `No se permiten pagos parciales: el pago debe ser exactamente ${totalCiclo.toFixed(2)}`);
    }
    const det = F.liquidar(cuotas, fecha, c.tasa_mora, monto, opcionesMora(c));
    const aplicado = det.filter(x => x.imputado.mora || x.imputado.interes || x.imputado.capital);
    for (const x of aplicado) {
      await conn.query(
        'UPDATE installments SET paid_mora = paid_mora + $1, paid_interes = paid_interes + $2, paid_capital = paid_capital + $3 WHERE id = $4',
        [x.imputado.mora, x.imputado.interes, x.imputado.capital, x.id]
      );
    }
    const { rows: payRows } = await conn.query(
      'INSERT INTO payments (customer_id, fecha, monto) VALUES ($1, $2, $3) RETURNING id',
      [c.id, fecha, monto]
    );
    return { paymentId: payRows[0].id, exigibleAntes: totalCiclo, aplicado: aplicado.map(x => ({ saleId: x.sale_id, cuota: x.n, ...x.imputado })) };
  });
}

module.exports = { registrarVenta, cotizarVenta, estadoCuenta, registrarPago, creditoUsado };

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const db = require('./db');

async function seedAdminIfConfigured() {
  const tipo = process.env.SUPERADMIN_DOCUMENT_TYPE;
  const documento = process.env.SUPERADMIN_DOCUMENT;
  const email = process.env.SUPERADMIN_EMAIL;
  const password = process.env.SUPERADMIN_PASSWORD;
  if (!tipo || !documento || !email || !password) return false;

  const digits = tipo === 'RUC' ? 11 : tipo === 'DNI' ? 8 : 0;
  if (!digits || !new RegExp(`^\\d{${digits}}$`).test(documento)) {
    throw new Error('SUPERADMIN_DOCUMENT_TYPE (DNI/RUC) y SUPERADMIN_DOCUMENT no son válidos');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('SUPERADMIN_EMAIL no es válido');
  if (password.length < 12 || password.length > 72) throw new Error('SUPERADMIN_PASSWORD debe tener entre 12 y 72 caracteres');
  if (tipo === 'DNI' && password.includes(documento)) throw new Error('SUPERADMIN_PASSWORD no puede contener el DNI del administrador');

  const lowerEmail = email.toLowerCase();
  const { rows: storeRows } = await db.query('SELECT id FROM stores WHERE tipo_documento = $1 AND documento = $2', [tipo, documento]);
  if (storeRows[0]) throw new Error('El documento del administrador global ya identifica un comercio');
  const { rows: userRows } = await db.query('SELECT id FROM users WHERE email = $1', [lowerEmail]);
  if (userRows[0]) throw new Error('El email del administrador global ya pertenece a una cuenta de negocio');

  const passwordHash = await bcrypt.hash(password, 12);
  await db.query(
    `INSERT INTO platform_admins (id, tipo_documento, documento, email, password_hash)
     VALUES (1, $1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET
       tipo_documento = EXCLUDED.tipo_documento,
       documento = EXCLUDED.documento,
       email = EXCLUDED.email,
       password_hash = EXCLUDED.password_hash`,
    [tipo, documento, lowerEmail, passwordHash]
  );
  return true;
}

async function applyLiveMigrations() {
  // Migraciones idempotentes sobre instalaciones ya existentes en Render PostgreSQL y PGlite local
  await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS moneda VARCHAR(3) NOT NULL DEFAULT 'PEN'`);
  await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS owner_name VARCHAR(120) NULL`);
  await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS telefono VARCHAR(20) NULL`);
  await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS direccion VARCHAR(160) NULL`);
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_products_moneda') THEN
        ALTER TABLE products ADD CONSTRAINT chk_products_moneda CHECK (moneda IN ('PEN', 'USD'));
      END IF;
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_lmc_check') THEN
        ALTER TABLE customers DROP CONSTRAINT customers_lmc_check;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_customers_lmc_v2') THEN
        ALTER TABLE customers ADD CONSTRAINT chk_customers_lmc_v2 CHECK (lmc > 0 AND lmc <= 10000);
      END IF;
    END $$;
  `);
}

async function initDb() {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await db.query(schema);
  await applyLiveMigrations();
  const seeded = await seedAdminIfConfigured();
  if (seeded) console.log('Base de datos verificada y administrador global configurado.');
  else console.log('Base de datos verificada (sin variables SUPERADMIN_* para autosiembra).');
}

module.exports = { initDb, seedAdminIfConfigured };

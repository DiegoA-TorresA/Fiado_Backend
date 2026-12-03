-- Esquema PostgreSQL para Fiado (créditos barriales)
CREATE TABLE IF NOT EXISTS stores (
  id SERIAL PRIMARY KEY,
  ruc CHAR(11) UNIQUE NULL,
  tipo_documento VARCHAR(3) NOT NULL CHECK (tipo_documento IN ('DNI', 'RUC')),
  documento VARCHAR(11) NOT NULL,
  owner_dni CHAR(8) NULL,
  owner_name VARCHAR(120) NULL,
  nombre_comercial VARCHAR(120) NOT NULL,
  giro VARCHAR(60) NOT NULL,
  telefono VARCHAR(20) NULL,
  direccion VARCHAR(160) NULL,
  contact_email VARCHAR(120) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('PENDING', 'ACTIVE', 'DISABLED')),
  CONSTRAINT uq_stores_documento UNIQUE (tipo_documento, documento)
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  store_id INT NOT NULL REFERENCES stores(id),
  email VARCHAR(120) UNIQUE NOT NULL,
  password_hash VARCHAR(100) NULL,
  role VARCHAR(10) NOT NULL CHECK (role IN ('ADMIN', 'CLIENTE')),
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  store_id INT NOT NULL REFERENCES stores(id),
  user_id INT NULL REFERENCES users(id),
  nombre VARCHAR(120) NOT NULL,
  dni CHAR(8) NOT NULL,
  telefono VARCHAR(15) NULL,
  direccion VARCHAR(160) NULL,
  email VARCHAR(120) NULL,
  lmc NUMERIC(10, 2) NOT NULL CHECK (lmc > 0 AND lmc <= 10000),
  dia_corte SMALLINT NOT NULL CHECK (dia_corte BETWEEN 1 AND 30),
  dia_pago SMALLINT NOT NULL CHECK (dia_pago BETWEEN 1 AND 30),
  tipo_tasa VARCHAR(3) NOT NULL CHECK (tipo_tasa IN ('TEA', 'TNA')),
  capitalizacion SMALLINT NOT NULL DEFAULT 1 CHECK (capitalizacion IN (1, 15, 30)),
  tasa NUMERIC(7, 4) NOT NULL CHECK (tasa <= 114.13),
  tipo_tasa_mora VARCHAR(3) NOT NULL DEFAULT 'TEA' CHECK (tipo_tasa_mora IN ('TEA', 'TNA')),
  tasa_mora NUMERIC(7, 4) NOT NULL CHECK (tasa_mora <= 15),
  moneda VARCHAR(3) NOT NULL DEFAULT 'PEN' CHECK (moneda IN ('PEN', 'USD')),
  plazo_max SMALLINT NOT NULL CHECK (plazo_max BETWEEN 1 AND 60),
  activo BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (store_id, dni),
  CHECK (dia_pago >= dia_corte)
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  store_id INT NOT NULL REFERENCES stores(id),
  nombre VARCHAR(120) NOT NULL,
  descripcion VARCHAR(255) NULL,
  marca VARCHAR(80) NULL,
  proveedor VARCHAR(120) NULL,
  unidad_medida VARCHAR(20) NOT NULL DEFAULT 'unidad',
  imagen_url VARCHAR(255) NULL,
  moneda VARCHAR(3) NOT NULL DEFAULT 'PEN' CHECK (moneda IN ('PEN', 'USD')),
  precio_contado NUMERIC(10, 2) NOT NULL,
  precio_lista NUMERIC(10, 2) NOT NULL,
  permite_fin_mes BOOLEAN NOT NULL DEFAULT TRUE,
  permite_cuotas BOOLEAN NOT NULL DEFAULT TRUE,
  activo BOOLEAN NOT NULL DEFAULT TRUE,
  CHECK (precio_lista >= precio_contado)
);

CREATE TABLE IF NOT EXISTS sales (
  id SERIAL PRIMARY KEY,
  store_id INT NOT NULL REFERENCES stores(id),
  customer_id INT NOT NULL REFERENCES customers(id),
  product_id INT NOT NULL REFERENCES products(id),
  fecha_compra DATE NOT NULL,
  cantidad INT NOT NULL DEFAULT 1 CHECK (cantidad BETWEEN 1 AND 9999),
  monto NUMERIC(10, 2) NOT NULL,
  plazo SMALLINT NOT NULL,
  fecha_pago_pactada DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS installments (
  id SERIAL PRIMARY KEY,
  sale_id INT NOT NULL REFERENCES sales(id),
  n SMALLINT NOT NULL,
  due_date DATE NOT NULL,
  capital NUMERIC(10, 2) NOT NULL,
  interes NUMERIC(10, 2) NOT NULL,
  paid_mora NUMERIC(10, 2) NOT NULL DEFAULT 0,
  paid_interes NUMERIC(10, 2) NOT NULL DEFAULT 0,
  paid_capital NUMERIC(10, 2) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  customer_id INT NOT NULL REFERENCES customers(id),
  fecha DATE NOT NULL,
  monto NUMERIC(10, 2) NOT NULL
);

CREATE TABLE IF NOT EXISTS password_tokens (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  token_hash CHAR(64) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_password_tokens_hash ON password_tokens (token_hash);

CREATE TABLE IF NOT EXISTS platform_admins (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  tipo_documento VARCHAR(3) NOT NULL CHECK (tipo_documento IN ('DNI', 'RUC')),
  documento VARCHAR(11) NOT NULL UNIQUE,
  email VARCHAR(120) NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

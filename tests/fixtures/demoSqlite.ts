import fs from 'node:fs';
import path from 'node:path';
import { loadSqlJs } from '../../plugins/connectors/sqlite/adapter';

const DEMO_SEED_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  tier TEXT NOT NULL DEFAULT 'standard',
  city TEXT,
  total_spent REAL NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_customers_tier ON customers(tier);
CREATE INDEX IF NOT EXISTS idx_customers_city ON customers(city);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  unit_price REAL NOT NULL,
  stock_qty INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  total_amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'CNY',
  ordered_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS system_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service_name TEXT NOT NULL,
  region TEXT NOT NULL,
  p95_latency_ms REAL NOT NULL,
  error_rate REAL NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE VIEW IF NOT EXISTS v_order_summary AS
SELECT
  o.order_no,
  c.full_name AS customer_name,
  c.tier AS customer_tier,
  o.status,
  o.total_amount,
  o.currency,
  COUNT(oi.id) AS line_items,
  o.ordered_at
FROM orders o
JOIN customers c ON c.id = o.customer_id
LEFT JOIN order_items oi ON oi.order_id = o.id
GROUP BY o.id;

INSERT INTO customers (full_name, email, tier, city, total_spent, is_active, created_at) VALUES
  ('示例客户 01', 'customer01@example.com', 'enterprise', '上海', 48920.50, 1, '2026-01-14 09:30:00'),
  ('示例客户 02', 'customer02@example.com', 'pro', '北京', 16450.00, 1, '2026-02-03 14:15:00'),
  ('示例客户 03', 'customer03@example.com', 'pro', '深圳', 12980.00, 1, '2026-02-18 11:20:00'),
  ('示例客户 04', 'customer04@example.com', 'enterprise', '新加坡', 63200.00, 1, '2026-03-01 08:05:00'),
  ('示例客户 05', 'customer05@example.com', 'standard', '杭州', 3890.00, 1, '2026-03-11 16:40:00'),
  ('示例客户 06', 'customer06@example.com', 'pro', '东京', 21400.00, 1, '2026-03-22 10:12:00'),
  ('示例客户 07', 'customer07@example.com', 'standard', '成都', 2150.00, 0, '2026-04-02 19:50:00'),
  ('示例客户 08', 'customer08@example.com', 'enterprise', '上海', 89500.00, 1, '2026-04-15 13:00:00');

INSERT INTO products (sku, name, category, unit_price, stock_qty, metadata_json) VALUES
  ('NX-DB-001', 'NexusDB Enterprise Cluster License', 'Software', 12800.00, 999, '{"seats":25,"support":"24x7"}'),
  ('NX-HW-002', 'NVMe Gen5 High-IOPS Storage Node', 'Hardware', 6499.00, 42, '{"capacity_tb":8,"iops":"1.2M"}'),
  ('NX-SW-003', 'Real-Time CDC Sync Engine', 'Software', 4200.00, 500, '{"connectors":["mysql","pg","mongo"]}'),
  ('NX-CL-004', 'Managed Redis Enterprise Shard', 'Cloud', 1850.00, 320, '{"memory_gb":64,"ha":true}'),
  ('NX-SEC-005', 'Zero-Trust SSH Bastion Appliance', 'Security', 3290.00, 75, '{"fips":true,"mfa":"webauthn"}'),
  ('NX-OBS-006', 'Query Profiler & Slow-Log Analyzer', 'Software', 2400.00, 450, '{"retention_days":90}');

INSERT INTO orders (order_no, customer_id, status, total_amount, currency, ordered_at) VALUES
  ('ORD-2026-0001', 1, 'completed', 25600.00, 'CNY', '2026-05-01 10:15:00'),
  ('ORD-2026-0002', 2, 'completed', 8400.00, 'CNY', '2026-05-03 15:40:00'),
  ('ORD-2026-0003', 3, 'processing', 12998.00, 'CNY', '2026-05-06 09:22:00'),
  ('ORD-2026-0004', 4, 'completed', 38400.00, 'USD', '2026-05-09 18:05:00'),
  ('ORD-2026-0005', 5, 'pending', 3700.00, 'CNY', '2026-05-12 11:50:00'),
  ('ORD-2026-0006', 8, 'completed', 51200.00, 'CNY', '2026-05-15 14:30:00'),
  ('ORD-2026-0007', 6, 'shipped', 9789.00, 'USD', '2026-05-18 07:45:00');

INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES
  (1, 1, 2, 12800.00),
  (2, 3, 2, 4200.00),
  (3, 2, 2, 6499.00),
  (4, 1, 3, 12800.00),
  (5, 4, 2, 1850.00),
  (6, 1, 4, 12800.00),
  (7, 2, 1, 6499.00),
  (7, 5, 1, 3290.00);

INSERT INTO system_metrics (service_name, region, p95_latency_ms, error_rate, recorded_at) VALUES
  ('sql-gateway', 'cn-shanghai', 12.4, 0.0012, '2026-05-20 08:00:00'),
  ('mongo-router', 'cn-shanghai', 18.7, 0.0008, '2026-05-20 08:05:00'),
  ('redis-proxy', 'cn-beijing', 1.9, 0.0001, '2026-05-20 08:10:00'),
  ('cdc-worker', 'ap-singapore', 34.2, 0.0025, '2026-05-20 08:15:00'),
  ('auth-bastion', 'cn-shenzhen', 8.3, 0.0000, '2026-05-20 08:20:00');
`;

export async function createDemoSqliteFile(targetPath: string): Promise<string> {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const SQL = await loadSqlJs();
  const db = new SQL.Database();
  try {
    db.run(DEMO_SEED_SQL);
    const binary = db.export();
    fs.writeFileSync(targetPath, Buffer.from(binary));
  } finally {
    db.close();
  }
  return targetPath;
}

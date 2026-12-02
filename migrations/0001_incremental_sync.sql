-- Migração 0001: Controle incremental (updated_at / deleted_at) e índices de cursor para /api/sync
-- Aplicar via: npx wrangler d1 migrations apply salao-essencial-db --remote
-- Reversão documentada em: docs/migrations/0001_incremental_sync_rollback.sql

ALTER TABLE clients ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE clients ADD COLUMN deleted_at INTEGER;
UPDATE clients
SET updated_at = COALESCE(CAST(strftime('%s', updatedAt) AS INTEGER), unixepoch())
WHERE updated_at = 0;
CREATE INDEX IF NOT EXISTS idx_clients_sync_cursor ON clients (updated_at, id);

ALTER TABLE appointments ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE appointments ADD COLUMN deleted_at INTEGER;
UPDATE appointments
SET updated_at = COALESCE(CAST(strftime('%s', updatedAt) AS INTEGER), unixepoch())
WHERE updated_at = 0;
CREATE INDEX IF NOT EXISTS idx_appointments_sync_cursor ON appointments (updated_at, id);

ALTER TABLE products ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN deleted_at INTEGER;
UPDATE products
SET updated_at = COALESCE(CAST(strftime('%s', COALESCE(updatedAt, createdAt)) AS INTEGER), unixepoch())
WHERE updated_at = 0;
CREATE INDEX IF NOT EXISTS idx_products_sync_cursor ON products (updated_at, id);

ALTER TABLE settings ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN deleted_at INTEGER;
UPDATE settings
SET updated_at = COALESCE(CAST(strftime('%s', updatedAt) AS INTEGER), unixepoch())
WHERE updated_at = 0;
CREATE INDEX IF NOT EXISTS idx_settings_sync_cursor ON settings (updated_at, id);

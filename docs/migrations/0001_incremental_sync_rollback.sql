-- Reversão da Migração 0001 (0001_incremental_sync.sql)
-- Executar manualmente somente em caso de rollback completo do sync incremental:
-- npx wrangler d1 execute salao-essencial-db --remote --file=docs/migrations/0001_incremental_sync_rollback.sql

DROP INDEX IF EXISTS idx_clients_sync_cursor;
DROP INDEX IF EXISTS idx_appointments_sync_cursor;
DROP INDEX IF EXISTS idx_products_sync_cursor;
DROP INDEX IF EXISTS idx_settings_sync_cursor;

ALTER TABLE clients DROP COLUMN deleted_at;
ALTER TABLE clients DROP COLUMN updated_at;

ALTER TABLE appointments DROP COLUMN deleted_at;
ALTER TABLE appointments DROP COLUMN updated_at;

ALTER TABLE products DROP COLUMN deleted_at;
ALTER TABLE products DROP COLUMN updated_at;

ALTER TABLE settings DROP COLUMN deleted_at;
ALTER TABLE settings DROP COLUMN updated_at;

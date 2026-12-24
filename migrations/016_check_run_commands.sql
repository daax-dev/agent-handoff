-- Migration 016: What a check ran, and when to stop waiting for it (#38)
ALTER TABLE check_runs ADD COLUMN command TEXT;
ALTER TABLE check_runs ADD COLUMN expires_at TEXT;

-- AI（Claude）の利用記録。1日あたりの回数の上限と、費用の確認に使う。
-- 入力した型式・AI の答えの文は残さない（数と結果だけ）。
-- ok: NULL = 実行中（回数の上限の数に入れる）/ 1 = 成功 / 0 = 失敗。
CREATE TABLE ai_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('spec_lookup', 'design_commentary')),
  model TEXT NOT NULL,
  ok INTEGER CHECK (ok IS NULL OR ok IN (0, 1)),
  error_kind TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  web_searches INTEGER NOT NULL DEFAULT 0 CHECK (web_searches >= 0),
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX ai_usage_user_action ON ai_usage (user_id, action, started_at);

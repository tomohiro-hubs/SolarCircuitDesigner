-- パネル・PCS の仕様（社内で共有する）。値は直列数・電流の安全計算に直結するので、
-- アプリの検証（worker/specs.ts）に加えて、ここでも最低限の物理的な条件を CHECK で守る。
-- status: unverified = 仕様書と未照合 / verified = 人が仕様書と照らして確認した。
-- source: builtin = 旧版に内蔵していた値 / user = 利用者が入力 / ai = AI が調べた値。
-- version: 書き換えのたびに 1 増やす（同時に編集したときの上書きを防ぐ）。

CREATE TABLE panels (
  id TEXT PRIMARY KEY,
  manufacturer TEXT NOT NULL CHECK (length(manufacturer) BETWEEN 1 AND 100),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 100),
  -- 型式の重複を防ぐ鍵（NFKC・大文字・空白を除いた形）。
  model_key TEXT NOT NULL UNIQUE,
  pmax REAL NOT NULL CHECK (pmax > 0),
  voc REAL NOT NULL CHECK (voc > 0),
  vmp REAL NOT NULL CHECK (vmp > 0 AND vmp < voc),
  isc REAL NOT NULL CHECK (isc > 0),
  imp REAL NOT NULL CHECK (imp > 0 AND imp < isc),
  -- %/℃。Voc の温度係数は必ず負（0 以上だと低温時の開放電圧を過小に見積もる）。
  temp_coeff_voc REAL NOT NULL CHECK (temp_coeff_voc < 0 AND temp_coeff_voc > -1),
  temp_coeff_isc REAL CHECK (temp_coeff_isc IS NULL OR (temp_coeff_isc >= 0 AND temp_coeff_isc <= 0.2)),
  temp_coeff_pmax REAL CHECK (temp_coeff_pmax IS NULL OR (temp_coeff_pmax < 0 AND temp_coeff_pmax > -1)),
  status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified')),
  source TEXT NOT NULL CHECK (source IN ('builtin', 'user', 'ai')),
  source_urls TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_urls) AND json_type(source_urls) = 'array'),
  note TEXT CHECK (note IS NULL OR length(note) <= 2000),
  verified_by TEXT,
  verified_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'verified') = (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);

CREATE TABLE pcs_models (
  id TEXT PRIMARY KEY,
  manufacturer TEXT NOT NULL CHECK (length(manufacturer) BETWEEN 1 AND 100),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 100),
  model_key TEXT NOT NULL UNIQUE,
  rated_power REAL NOT NULL CHECK (rated_power > 0),                -- W
  efficiency REAL CHECK (efficiency IS NULL OR (efficiency > 0 AND efficiency <= 100)), -- %
  total_circuits INTEGER NOT NULL CHECK (total_circuits >= 1),
  mppt_count INTEGER NOT NULL CHECK (mppt_count >= 1 AND mppt_count <= total_circuits),
  rated_input_voltage REAL CHECK (rated_input_voltage IS NULL OR rated_input_voltage > 0),
  startup_voltage REAL CHECK (startup_voltage IS NULL OR startup_voltage > 0),
  mppt_min_voltage REAL NOT NULL CHECK (mppt_min_voltage > 0),
  mppt_max_voltage REAL NOT NULL CHECK (mppt_max_voltage > mppt_min_voltage),
  max_input_voltage REAL NOT NULL CHECK (max_input_voltage >= mppt_max_voltage),
  max_input_current_per_circuit REAL NOT NULL CHECK (max_input_current_per_circuit > 0),
  max_isc_per_circuit REAL NOT NULL CHECK (max_isc_per_circuit > 0),
  max_isc_total REAL NOT NULL CHECK (max_isc_total > 0),
  status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified')),
  source TEXT NOT NULL CHECK (source IN ('builtin', 'user', 'ai')),
  source_urls TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_urls) AND json_type(source_urls) = 'array'),
  note TEXT CHECK (note IS NULL OR length(note) <= 2000),
  verified_by TEXT,
  verified_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'verified') = (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);

-- 変更の記録（誰がいつ何をどう変えたか）。仕様値の取り違えを後から追えるようにする。
CREATE TABLE spec_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL CHECK (entity IN ('panel', 'pcs')),
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'verify', 'delete', 'import')),
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  user_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX spec_audit_entity ON spec_audit (entity, entity_id, id);

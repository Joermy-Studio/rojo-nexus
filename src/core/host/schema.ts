import type { Migration } from "../db";

export const HOST_MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  epoch TEXT NOT NULL,
  head_revision INTEGER NOT NULL DEFAULT 0,
  host_public_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  place_id INTEGER,
  universe_id INTEGER
);
CREATE TABLE entries (
  path_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file','dir')),
  hash TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  updated_by TEXT
);
CREATE TABLE clients (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  device_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','developer','viewer')),
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  acked_revision INTEGER NOT NULL DEFAULT 0,
  invite_id TEXT
);
CREATE TABLE ops (
  revision INTEGER PRIMARY KEY,
  op_id TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES clients(id),
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  new_path TEXT,
  base_revision INTEGER NOT NULL,
  base_hash TEXT,
  hash TEXT,
  prev_hash TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL,
  client_ts TEXT,
  host_ts TEXT NOT NULL,
  merged INTEGER NOT NULL DEFAULT 0,
  conflict_id TEXT
);
CREATE INDEX ops_path ON ops(path);
CREATE TABLE op_results (
  op_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  url TEXT
);
CREATE TABLE locks (
  id TEXT PRIMARY KEY,
  path_key TEXT NOT NULL,
  path TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('file','dir')),
  owner_client_id TEXT NOT NULL REFERENCES clients(id),
  owner_label TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX locks_path ON locks(path_key);
CREATE TABLE conflicts (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  type TEXT NOT NULL,
  reason TEXT NOT NULL,
  base_hash TEXT,
  proposed_hash TEXT,
  current_hash TEXT,
  base_revision INTEGER NOT NULL,
  current_revision INTEGER NOT NULL,
  proposer_client_id TEXT NOT NULL REFERENCES clients(id),
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  feature TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  owner_client_id TEXT REFERENCES clients(id),
  owner_label TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_deps (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  from_client_id TEXT NOT NULL,
  from_label TEXT NOT NULL,
  to_label TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  label TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE TABLE studio_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder_client_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT
);
INSERT INTO studio_lease (id, generation) VALUES (1, 0);
CREATE TABLE studio_manifest (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT,
  place_id INTEGER,
  json TEXT,
  updated_at TEXT
);
INSERT INTO studio_manifest (id) VALUES (1);
CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  client_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
];

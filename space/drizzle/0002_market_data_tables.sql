DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE watch_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL DEFAULT 'manual',
  group_name TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE quotes (
  symbol TEXT PRIMARY KEY,
  last_done REAL,
  prev_close REAL,
  open REAL,
  high REAL,
  low REAL,
  volume REAL,
  turnover REAL,
  trade_status TEXT,
  quote_ts INTEGER,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE statics (
  symbol TEXT PRIMARY KEY,
  name_cn TEXT,
  name_en TEXT,
  exchange TEXT,
  currency TEXT,
  lot_size INTEGER,
  eps_ttm REAL,
  bps REAL,
  dividend_yield REAL,
  total_shares REAL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE candles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  period TEXT NOT NULL,
  ts INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  turnover REAL NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE UNIQUE INDEX candles_symbol_period_ts ON candles (symbol, period, ts);
--> statement-breakpoint
CREATE TABLE intraday_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  session_date TEXT NOT NULL,
  ts INTEGER NOT NULL,
  price REAL NOT NULL,
  avg_price REAL,
  volume REAL NOT NULL DEFAULT 0,
  turnover REAL NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE UNIQUE INDEX intraday_symbol_ts ON intraday_points (symbol, ts);
--> statement-breakpoint
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

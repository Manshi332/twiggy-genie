-- Twiggy schema. Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE,
  password_hash TEXT,
  name          TEXT NOT NULL DEFAULT '',
  diet          TEXT NOT NULL DEFAULT 'veg' CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens     JSONB NOT NULL DEFAULT '[]',
  address       TEXT NOT NULL DEFAULT '',
  city          TEXT NOT NULL DEFAULT 'Bengaluru',
  lat           DOUBLE PRECISION NOT NULL,
  lng           DOUBLE PRECISION NOT NULL,
  budget        INTEGER NOT NULL DEFAULT 500,
  is_eval       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  city                TEXT NOT NULL,
  cuisine             TEXT NOT NULL,
  description         TEXT NOT NULL,      -- raw text from the dataset, never sent to an LLM as-is
  safe_description    TEXT NOT NULL,      -- sanitised text that tools return
  description_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  lat                 DOUBLE PRECISION NOT NULL,
  lng                 DOUBLE PRECISION NOT NULL,
  rating              REAL NOT NULL,
  open_hours          TEXT NOT NULL,
  is_open             BOOLEAN NOT NULL,
  price_band          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants (city);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly BOOLEAN NOT NULL,
  spice_level   INTEGER NOT NULL,
  allergens     JSONB NOT NULL DEFAULT '[]',
  price         INTEGER NOT NULL,
  prep_minutes  INTEGER NOT NULL,
  rating        REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes (restaurant_id);

-- One cart per user, one restaurant per cart (restaurant derived from the items).
CREATE TABLE IF NOT EXISTS cart_items (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 50),
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id)
);

-- preview_order writes a row here; place_order must present its id.
CREATE TABLE IF NOT EXISTS order_previews (
  id           TEXT PRIMARY KEY,          -- the confirmation id
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash    TEXT NOT NULL,             -- hash of the exact cart that was previewed
  restaurant_id TEXT NOT NULL,
  items        JSONB NOT NULL,
  total        INTEGER NOT NULL,
  eta_minutes  INTEGER NOT NULL,
  high_value   BOOLEAN NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS orders (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id TEXT NOT NULL UNIQUE REFERENCES order_previews(id),
  items           JSONB NOT NULL,
  total           INTEGER NOT NULL,
  address         TEXT NOT NULL,
  eta_minutes     INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  placed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders (user_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   TEXT NOT NULL,
  at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, status)
);

-- Genie chat sessions (multi-turn memory + confirmation state).
CREATE TABLE IF NOT EXISTS chat_sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages   JSONB NOT NULL DEFAULT '[]',
  state      JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Group orders (bonus) ----------
-- A host opens a group, shares a link, friends join and add items from their own carts.
-- Each item belongs to the member who added it and is checked against THAT member's diet/allergens.
CREATE TABLE IF NOT EXISTS group_orders (
  id            TEXT PRIMARY KEY,
  share_code    TEXT NOT NULL UNIQUE,
  host_user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),   -- locked by the first item added
  status        TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PLACED','CANCELLED')),
  order_id      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id  TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS group_items (
  group_id TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 50),
  PRIMARY KEY (group_id, user_id, dish_id)
);
ALTER TABLE order_previews ADD COLUMN IF NOT EXISTS group_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS group_id TEXT;

-- 0014: procurement. A project asks for materials, suppliers quote, the client accepts one, the supplier delivers,
-- and the supplier is paid from the project's escrow once the delivery is checked.
CREATE TABLE material_requests (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_by        TEXT NOT NULL REFERENCES users(id),
  title             TEXT NOT NULL,
  -- [{ "description": "Dangote cement 50kg", "quantity": 200, "unit": "bags" }, ...]
  items_json        TEXT NOT NULL,
  needed_by         TEXT,
  delivery_address  TEXT,
  notes             TEXT,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','ordered','delivered','verified','cancelled')),
  -- Filled in when a quote is accepted: this is the purchase order.
  accepted_quote_id TEXT,
  supplier_id       TEXT REFERENCES users(id),
  order_total_kobo  INTEGER,
  order_number      TEXT,
  ordered_at        TEXT,
  delivered_at      TEXT,
  delivery_note     TEXT,
  verified_at       TEXT,
  cancelled_at      TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_material_requests_project ON material_requests(project_id, created_at);
CREATE INDEX idx_material_requests_status ON material_requests(status, created_at);
CREATE INDEX idx_material_requests_supplier ON material_requests(supplier_id);
-- Every purchase order number is unique.
CREATE UNIQUE INDEX idx_material_requests_po ON material_requests(order_number) WHERE order_number IS NOT NULL;

CREATE TABLE material_quotes (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES material_requests(id) ON DELETE CASCADE,
  supplier_id   TEXT NOT NULL REFERENCES users(id),
  -- [{ "unitPriceKobo": 1250000 }, ...] in the same order as the request's items
  lines_json    TEXT NOT NULL,
  total_kobo    INTEGER NOT NULL CHECK (total_kobo > 0),
  delivery_days INTEGER NOT NULL CHECK (delivery_days >= 0 AND delivery_days <= 365),
  valid_until   TEXT,
  notes         TEXT,
  status        TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','shortlisted','accepted','rejected','withdrawn')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (request_id, supplier_id)
);
CREATE INDEX idx_material_quotes_supplier ON material_quotes(supplier_id, created_at);

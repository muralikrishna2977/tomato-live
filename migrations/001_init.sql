CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,          -- customer's saved address
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- A restaurant or rider shares its id with its user, so the token subject is the resource id.
CREATE TABLE restaurants (
  id           uuid PRIMARY KEY REFERENCES users (id),
  name         text NOT NULL,
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 1 AND 180),
  sandbox      boolean NOT NULL DEFAULT false
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants (id),
  name          text NOT NULL,
  price_cents   int NOT NULL CHECK (price_cents > 0),
  available     boolean NOT NULL DEFAULT true
);
CREATE INDEX menu_items_restaurant ON menu_items (restaurant_id);

-- active = accepted and undelivered orders; reserved = live offers.
-- The CHECK makes exceeding capacity impossible, whatever the application does.
CREATE TABLE riders (
  id             uuid PRIMARY KEY REFERENCES users (id),
  capacity       int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_count   int NOT NULL DEFAULT 0 CHECK (active_count >= 0),
  reserved_count int NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
  CONSTRAINT rider_within_capacity CHECK (active_count + reserved_count <= capacity)
);

CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users (id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants (id),
  rider_id        uuid REFERENCES riders (id),
  items           jsonb NOT NULL,
  total_cents     int NOT NULL CHECK (total_cents > 0),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'UNPAID'
                  CHECK (payment_status IN ('UNPAID', 'PAID', 'REFUND_PENDING')),
  dropoff_lat     double precision NOT NULL,
  dropoff_lng     double precision NOT NULL,
  prep_minutes    int NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz,
  confirmed_at    timestamptz,               -- restaurant acknowledged the paid order
  ready_at        timestamptz,
  dispatch_since  timestamptz,               -- start of the current rider search
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  promised_at     timestamptz NOT NULL,
  UNIQUE (customer_id, idempotency_key),
  CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX orders_waiting ON orders (dispatch_since) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_rider_active ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX orders_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX orders_promised ON orders (promised_at);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders (id),
  rider_id     uuid NOT NULL REFERENCES riders (id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'WITHDRAWN', 'RELEASED')),
  distance_m   int NOT NULL,
  batched      boolean NOT NULL DEFAULT false,
  surge        boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- The database itself refuses a second live offer or a second winner for an order.
CREATE UNIQUE INDEX one_pending_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_expiry ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_order ON offers (order_id);

CREATE TABLE order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders (id),
  type       text NOT NULL,
  actor_id   uuid,
  actor_role text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_order ON order_events (order_id, id);

CREATE TABLE payment_events (
  id          text PRIMARY KEY,               -- provider event id: replays collide here
  type        text NOT NULL,
  order_id    uuid,
  amount_cents int,
  received_at timestamptz NOT NULL DEFAULT now()
);

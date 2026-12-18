"use strict";
/*
 * HaulLane Production server — PostgreSQL / Supabase edition.
 *
 * The database lives in Supabase (managed PostgreSQL in the cloud).
 * This server connects to it with DATABASE_URL and serves the same
 * six-module app as the SQLite edition: shipper portal, loadboard,
 * dispatch, driver app with inspection/signature/eBOL, invoices,
 * analytics, RU/EN. Dispatch, driver and shipper sign in from
 * different devices and share one database.
 *
 * Tables: users, sessions, drivers, orders, invoices, activity, meta.
 * Orders/invoices keep indexed columns (status, driver, price, dates)
 * plus a JSONB payload for nested vehicle/pickup/delivery/inspection
 * objects (photos and signatures included).
 *
 * Auth: username + password (scrypt hash), httpOnly session cookie,
 * roles admin | dispatcher | driver | shipper, enforced server-side.
 *
 * Security note: the app tables live in Supabase's public schema, so
 * Row Level Security is enabled with no policies — the anon/authenticated
 * API roles can read nothing. Only this server (direct Postgres
 * connection) accesses the data. Never put DATABASE_URL in the browser.
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const DATABASE_URL = process.env.DATABASE_URL;
const ALLOW_DEMO_RESET = process.env.ALLOW_DEMO_RESET === "1";
const SESSION_DAYS = 14;
const MAX_BODY = 25 * 1024 * 1024; // inspection photos travel as data URLs

if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set. Copy the connection string from");
  console.error("Supabase Dashboard -> Project Settings -> Database -> Connection string");
  console.error("(use the Session pooler URI) into DATABASE_URL. See README.md.");
  process.exit(1);
}
const needsSsl = /supabase\.(co|com)/.test(DATABASE_URL) || process.env.PGSSLMODE === "require";
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
  connectionTimeoutMillis: 15000, // fail loudly instead of hanging on a wrong host
  query_timeout: 20000,
});
pool.on("error", e => console.error("PostgreSQL pool error:", e.message));

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','dispatcher','driver','shipper')),
    driver_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE IF NOT EXISTS drivers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, truck TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    driver_id TEXT,
    price NUMERIC NOT NULL DEFAULT 0,
    miles NUMERIC NOT NULL DEFAULT 0,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
  CREATE INDEX IF NOT EXISTS idx_orders_driver ON orders(driver_id);
  CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    amount NUMERIC NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    issued DATE, due DATE,
    payload JSONB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_invoices_order ON invoices(order_id);
  CREATE TABLE IF NOT EXISTS activity (
    id BIGSERIAL PRIMARY KEY,
    at DATE NOT NULL, text_ru TEXT NOT NULL, text_en TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- Deny the Supabase anon/authenticated API roles; only this server connects.
  ALTER TABLE users ENABLE ROW LEVEL SECURITY;
  ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE drivers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
  ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
  ALTER TABLE activity ENABLE ROW LEVEL SECURITY;
  ALTER TABLE meta ENABLE ROW LEVEL SECURITY;
`;

/* ---------------- seed data (fictional demo rows, first run only) ---------------- */
function isoOffset(days){ var d=new Date(); d.setDate(d.getDate()+days); return d.toISOString().slice(0,10); }
function seedData(){
  return {
    seq: 1048, invSeq: 502,
    drivers: [
      {id:"drv1", name:"Alex Morgan", truck:"Peterbilt 579 · 9-car hauler"},
      {id:"drv2", name:"Jordan Lee", truck:"Kenworth T680 · 7-car hauler"},
      {id:"drv3", name:"Sam Rivera", truck:"Freightliner Cascadia · 5-car hauler"}
    ],
    orders: [
      {id:"HL-1041", status:"posted", price:650, miles:410, driverId:null,
       vehicle:{year:"2022",make:"Toyota",model:"Camry",vin:"4T1C11AK8NU012345"},
       pickup:{name:"Music City Auto Auction",city:"Nashville",state:"TN",address:"1400 Auction Way",contact:"Gate office",phone:"(615) 555-0142",date:isoOffset(1),window:"8 AM–5 PM"},
       delivery:{name:"Queen City Motors",city:"Charlotte",state:"NC",address:"8820 Independence Blvd",contact:"Receiving",phone:"(704) 555-0119",date:isoOffset(3),window:"9 AM–6 PM"},
       notes:"Runs and drives. Keys at gate.", pickupInsp:null, deliveryInsp:null},
      {id:"HL-1042", status:"posted", price:1150, miles:1060, driverId:null,
       vehicle:{year:"2021",make:"Ford",model:"F-150",vin:"1FTFW1E50MFA67890"},
       pickup:{name:"Lone Star Dealer Group",city:"Dallas",state:"TX",address:"2210 Stemmons Fwy",contact:"Used car mgr",phone:"(214) 555-0177",date:isoOffset(2),window:"9 AM–4 PM"},
       delivery:{name:"Desert Auto Exchange",city:"Phoenix",state:"AZ",address:"4550 W Camelback Rd",contact:"Lot attendant",phone:"(602) 555-0133",date:isoOffset(5),window:"8 AM–5 PM"},
       notes:"Crew cab, lifted. Check height.", pickupInsp:null, deliveryInsp:null},
      {id:"HL-1043", status:"booked", price:780, miles:660, driverId:null,
       vehicle:{year:"2023",make:"Tesla",model:"Model 3",vin:"5YJ3E1EA7PF123456"},
       pickup:{name:"Peachtree EV Center",city:"Atlanta",state:"GA",address:"3100 Peachtree Rd NE",contact:"Delivery team",phone:"(404) 555-0128",date:isoOffset(1),window:"10 AM–3 PM"},
       delivery:{name:"Private customer",city:"Miami",state:"FL",address:"1200 Biscayne Blvd",contact:"Home delivery",phone:"(305) 555-0161",date:isoOffset(3),window:"Call 1 hr ahead"},
       notes:"EV — keep charge above 30%.", pickupInsp:null, deliveryInsp:null},
      {id:"HL-1044", status:"assigned", price:720, miles:525, driverId:"drv1",
       vehicle:{year:"2020",make:"Jeep",model:"Wrangler",vin:"1C4HJXEN8LW234567"},
       pickup:{name:"Mile High Off-Road",city:"Denver",state:"CO",address:"7700 E Colfax Ave",contact:"Service desk",phone:"(303) 555-0155",date:isoOffset(0),window:"8 AM–12 PM"},
       delivery:{name:"Wasatch Auto Sales",city:"Salt Lake City",state:"UT",address:"2900 S State St",contact:"Receiving",phone:"(801) 555-0104",date:isoOffset(2),window:"9 AM–5 PM"},
       notes:"Soft top installed.", pickupInsp:null, deliveryInsp:null},
      {id:"HL-1045", status:"picked", price:380, miles:185, driverId:"drv2",
       vehicle:{year:"2019",make:"Honda",model:"Accord",vin:"1HGCV1F30KA345678"},
       pickup:{name:"Windy City Auction",city:"Chicago",state:"IL",address:"5100 W Roosevelt Rd",contact:"Gate 3",phone:"(773) 555-0190",date:isoOffset(-1),window:"8 AM–5 PM"},
       delivery:{name:"Circle City Cars",city:"Indianapolis",state:"IN",address:"6400 E Washington St",contact:"Lot mgr",phone:"(317) 555-0122",date:isoOffset(0),window:"9 AM–6 PM"},
       notes:"", pickupInsp:{condition:"ok",damage:"",photos:[],signer:"Gate 3 — R. Collins",sig:null,at:isoOffset(-1)}, deliveryInsp:null},
      {id:"HL-1046", status:"invoiced", price:420, miles:175, driverId:"drv3",
       vehicle:{year:"2022",make:"BMW",model:"X5",vin:"5UXCR6C05N9L45678"},
       pickup:{name:"Emerald City BMW",city:"Seattle",state:"WA",address:"1002 Airport Way S",contact:"Pre-owned dept",phone:"(206) 555-0147",date:isoOffset(-9),window:"9 AM–4 PM"},
       delivery:{name:"Rose City Autohaus",city:"Portland",state:"OR",address:"1800 SE Grand Ave",contact:"Receiving",phone:"(503) 555-0186",date:isoOffset(-8),window:"9 AM–5 PM"},
       notes:"", pickupInsp:{condition:"ok",damage:"",photos:[],signer:"Pre-owned dept",sig:null,at:isoOffset(-9)},
       deliveryInsp:{condition:"ok",damage:"",photos:[],signer:"Receiving — M. Chen",sig:null,at:isoOffset(-8)}},
      {id:"HL-1047", status:"paid", price:350, miles:165, driverId:"drv1",
       vehicle:{year:"2021",make:"Chevrolet",model:"Silverado",vin:"3GCUYDED8MG567890"},
       pickup:{name:"Bayou City Trucks",city:"Houston",state:"TX",address:"9900 Gulf Fwy",contact:"Sales office",phone:"(713) 555-0111",date:isoOffset(-14),window:"8 AM–5 PM"},
       delivery:{name:"Capital City Motors",city:"Austin",state:"TX",address:"5300 S IH-35",contact:"Receiving",phone:"(512) 555-0173",date:isoOffset(-13),window:"9 AM–6 PM"},
       notes:"", pickupInsp:{condition:"ok",damage:"",photos:[],signer:"Sales office",sig:null,at:isoOffset(-14)},
       deliveryInsp:{condition:"ok",damage:"",photos:[],signer:"Receiving — J. Ortiz",sig:null,at:isoOffset(-13)}}
    ],
    invoices: [
      {id:"INV-500", orderId:"HL-1046", amount:420, status:"sent", issued:isoOffset(-8), due:isoOffset(-1)},
      {id:"INV-501", orderId:"HL-1047", amount:350, status:"paid", issued:isoOffset(-13), due:isoOffset(-6)}
    ],
    activity: [
      {at:isoOffset(-1), text:{ru:"HL-1045: pickup подтверждён водителем Jordan Lee",en:"HL-1045: pickup confirmed by Jordan Lee"}},
      {at:isoOffset(-1), text:{ru:"HL-1044: назначен водитель Alex Morgan",en:"HL-1044: driver Alex Morgan assigned"}},
      {at:isoOffset(-2), text:{ru:"HL-1043: груз забронирован перевозчиком",en:"HL-1043: load booked by carrier"}},
      {at:isoOffset(-8), text:{ru:"INV-500 выставлен и отправлен (HL-1046)",en:"INV-500 issued and sent (HL-1046)"}}
    ]
  };
}




async function metaGet(client, key, fallback) {
  const r = await client.query("SELECT value FROM meta WHERE key = $1", [key]);
  return r.rows.length ? r.rows[0].value : fallback;
}
async function metaSet(client, key, value) {
  await client.query(
    "INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value",
    [key, String(value)]);
}

async function writeState(state) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM drivers");
    await client.query("DELETE FROM orders");
    await client.query("DELETE FROM invoices");
    await client.query("DELETE FROM activity");
    for (const d of state.drivers)
      await client.query("INSERT INTO drivers(id,name,truck) VALUES($1,$2,$3)", [d.id, d.name, d.truck || ""]);
    for (const o of state.orders)
      await client.query(
        "INSERT INTO orders(id,status,driver_id,price,miles,payload,updated_at) VALUES($1,$2,$3,$4,$5,$6,now())",
        [o.id, o.status, o.driverId || null, Number(o.price) || 0, Number(o.miles) || 0, JSON.stringify(o)]);
    for (const inv of state.invoices)
      await client.query(
        "INSERT INTO invoices(id,order_id,amount,status,issued,due,payload) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [inv.id, inv.orderId, Number(inv.amount) || 0, inv.status, inv.issued || null, inv.due || null, JSON.stringify(inv)]);
    // activity is newest-first in the app; insert oldest-first so ids preserve order
    for (const a of [...state.activity].reverse())
      await client.query("INSERT INTO activity(at,text_ru,text_en) VALUES($1,$2,$3)",
        [a.at, (a.text && a.text.ru) || "", (a.text && a.text.en) || ""]);
    await metaSet(client, "seq", state.seq);
    await metaSet(client, "invSeq", state.invSeq);
    await metaSet(client, "version", Number(await metaGet(client, "version", "0")) + 1);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

function dateOnly(v) {
  if (!v) return v;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}
async function readState() {
  const [drivers, orders, invoices, activity, seq, invSeq, version] = await Promise.all([
    pool.query("SELECT id,name,truck FROM drivers ORDER BY id"),
    pool.query("SELECT payload FROM orders ORDER BY id"),
    pool.query("SELECT payload FROM invoices ORDER BY id"),
    pool.query("SELECT at,text_ru,text_en FROM activity ORDER BY id DESC LIMIT 40"),
    metaGet(pool, "seq", "1048"),
    metaGet(pool, "invSeq", "502"),
    metaGet(pool, "version", "0"),
  ]);
  return {
    seq: Number(seq),
    invSeq: Number(invSeq),
    drivers: drivers.rows,
    orders: orders.rows.map(r => (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload)),
    invoices: invoices.rows.map(r => (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload)),
    activity: activity.rows.map(r => ({ at: dateOnly(r.at), text: { ru: r.text_ru, en: r.text_en } })),
    version: Number(version),
  };
}

/* ---------------- users / auth ---------------- */
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
async function createUser(username, password, role, driverId) {
  const salt = crypto.randomBytes(16).toString("hex");
  await pool.query(
    "INSERT INTO users(username,pass_hash,salt,role,driver_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(username) DO NOTHING",
    [username, hashPassword(password, salt), salt, role, driverId || null]);
}
async function init() {
  await pool.query(SCHEMA_SQL);
  // Override every password via env vars before the first production run.
  await createUser(process.env.ADMIN_USER || "admin", process.env.ADMIN_PASSWORD || "admin123", "admin");
  await createUser(process.env.DISPATCHER_USER || "dispatcher", process.env.DISPATCHER_PASSWORD || "dispatch123", "dispatcher");
  await createUser(process.env.DRIVER_USER || "driver", process.env.DRIVER_PASSWORD || "driver123", "driver", "drv1");
  await createUser(process.env.SHIPPER_USER || "shipper", process.env.SHIPPER_PASSWORD || "shipper123", "shipper");
  const n = (await pool.query("SELECT COUNT(*)::int AS n FROM orders")).rows[0].n;
  if (n === 0 && process.env.SEED_DEMO !== "0") await writeState(seedData());
  if (!(await metaGet(pool, "version", null))) await metaSet(pool, "version", "1");
}
async function verifyLogin(username, password) {
  const r = await pool.query("SELECT * FROM users WHERE username = $1", [String(username || "")]);
  if (!r.rows.length) return null;
  const user = r.rows[0];
  const candidate = Buffer.from(hashPassword(String(password || ""), user.salt), "hex");
  const expected = Buffer.from(user.pass_hash, "hex");
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) return null;
  return user;
}
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const hash = crypto.createHash("sha256").update(token).digest("hex");
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)", [hash, userId, expires]);
  return token;
}
async function userFromRequest(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/(?:^|;\s*)hl_session=([a-f0-9]{64})/);
  if (!m) return null;
  const hash = crypto.createHash("sha256").update(m[1]).digest("hex");
  const r = await pool.query(
    `SELECT u.id,u.username,u.role,u.driver_id FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [hash]);
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return { id: row.id, username: row.username, role: row.role, driverId: row.driver_id };
}
function sessionCookie(req, token, maxAge) {
  const secure = process.env.COOKIE_SECURE === "1" || req.headers["x-forwarded-proto"] === "https";
  return `hl_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` + (secure ? "; Secure" : "");
}

/* ---------------- write authorization ----------------
 * The client syncs the whole app state; the server diffs it against the
 * database and only allows changes the caller's role may make. */
function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function authorizeStateWrite(user, current, next) {
  if (user.role === "admin" || user.role === "dispatcher") return null;
  const curOrders = new Map(current.orders.map(o => [o.id, o]));
  const nextOrders = new Map(next.orders.map(o => [o.id, o]));
  const curInv = new Map(current.invoices.map(i => [i.id, i]));
  if (!sameJson(current.drivers, next.drivers)) return "drivers are read-only for your role";

  if (user.role === "driver") {
    for (const id of curOrders.keys()) if (!nextOrders.has(id)) return "drivers cannot delete orders";
    for (const [id, o] of nextOrders) {
      const before = curOrders.get(id);
      if (!before) return "drivers cannot create orders";
      if (!sameJson(before, o) && (before.driverId !== user.driverId || o.driverId !== user.driverId))
        return "drivers can only update their own assigned loads";
    }
    for (const inv of next.invoices) {
      const before = curInv.get(inv.id);
      if (before && !sameJson(before, inv)) return "drivers cannot change existing invoices";
      if (!before) {
        const order = nextOrders.get(inv.orderId);
        if (!order || order.driverId !== user.driverId) return "invoice must belong to your load";
      }
    }
    if (next.invoices.length < current.invoices.length) return "drivers cannot delete invoices";
    return null;
  }
  if (user.role === "shipper") {
    for (const [id, o] of curOrders) {
      const after = nextOrders.get(id);
      if (!after) return "shippers cannot delete orders";
      if (!sameJson(o, after)) return "shippers cannot edit existing orders";
    }
    for (const [id, o] of nextOrders)
      if (!curOrders.has(id) && o.status !== "posted") return "new shipper orders must start as posted";
    if (!sameJson(current.invoices, next.invoices)) return "invoices are read-only for shippers";
    return null;
  }
  return "unknown role";
}
function validateState(s) {
  if (!s || typeof s !== "object") return "state must be an object";
  for (const k of ["drivers", "orders", "invoices", "activity"])
    if (!Array.isArray(s[k])) return `state.${k} must be an array`;
  if (s.orders.length > 5000 || s.invoices.length > 5000) return "state too large";
  for (const o of s.orders)
    if (!o.id || !o.status || !o.vehicle || !o.pickup || !o.delivery) return "malformed order";
  for (const inv of s.invoices)
    if (!inv.id || !inv.orderId || !inv.status) return "malformed invoice";
  s.seq = Number(s.seq) || 1048;
  s.invSeq = Number(s.invSeq) || 502;
  s.activity = s.activity.slice(0, 40);
  return null;
}

/* ---------------- HTTP plumbing ---------------- */
const loginAttempts = new Map(); // ip -> {count, resetAt}
function loginRateLimited(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || rec.resetAt < now) { loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60e3 }); return false; }
  rec.count += 1;
  return rec.count > 20;
}
function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...(extraHeaders || {}) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
const INDEX_PATH = fs.existsSync(path.join(__dirname, "public", "index.html"))
  ? path.join(__dirname, "public", "index.html")
  : path.join(__dirname, "index.html"); // flat layout (e.g. uploaded to GitHub root)
const INDEX_HTML = fs.readFileSync(INDEX_PATH);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "same-origin");
  try {
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'",
      });
      return res.end(INDEX_HTML);
    }
    if (url.pathname === "/favicon.ico") { res.writeHead(204); return res.end(); }
    if (url.pathname === "/api/health") {
      await pool.query("SELECT 1");
      return sendJson(res, 200, { ok: true, db: "postgresql" });
    }

    if (url.pathname === "/api/login" && req.method === "POST") {
      if (loginRateLimited(req.socket.remoteAddress || "?"))
        return sendJson(res, 429, { error: "too many login attempts, wait 10 minutes" });
      const body = JSON.parse(await readBody(req) || "{}");
      const user = await verifyLogin(body.username, body.password);
      if (!user) return sendJson(res, 401, { error: "invalid username or password" });
      const token = await createSession(user.id);
      return sendJson(res, 200,
        { user: { username: user.username, role: user.role, driverId: user.driver_id } },
        { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
    }

    const user = await userFromRequest(req);
    if (!user) return sendJson(res, 401, { error: "login required" });

    if (url.pathname === "/api/logout" && req.method === "POST") {
      const m = (req.headers.cookie || "").match(/hl_session=([a-f0-9]{64})/);
      if (m) await pool.query("DELETE FROM sessions WHERE token_hash = $1",
        [crypto.createHash("sha256").update(m[1]).digest("hex")]);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
    }
    if (url.pathname === "/api/me") return sendJson(res, 200, { user });
    if (url.pathname === "/api/state" && req.method === "GET")
      return sendJson(res, 200, { state: await readState(), user });
    if (url.pathname === "/api/state" && req.method === "PUT") {
      const body = JSON.parse(await readBody(req) || "{}");
      const invalid = validateState(body.state);
      if (invalid) return sendJson(res, 400, { error: invalid });
      const current = await readState();
      if (Number(body.version) !== current.version)
        return sendJson(res, 409, { error: "state changed on the server, reload", state: current });
      const denied = authorizeStateWrite(user, current, body.state);
      if (denied) return sendJson(res, 403, { error: denied });
      await writeState(body.state);
      return sendJson(res, 200, { ok: true, version: Number(await metaGet(pool, "version", "0")) });
    }
    if (url.pathname === "/api/reset" && req.method === "POST") {
      if (user.role !== "admin") return sendJson(res, 403, { error: "admin only" });
      if (!ALLOW_DEMO_RESET) return sendJson(res, 403, { error: "demo reset disabled (set ALLOW_DEMO_RESET=1)" });
      await writeState(seedData());
      return sendJson(res, 200, { ok: true, state: await readState() });
    }
    if (url.pathname === "/api/admin/backup" && req.method === "GET") {
      if (user.role !== "admin") return sendJson(res, 403, { error: "admin only" });
      // JSON export of all app tables (Supabase also makes its own DB backups).
      const dump = {
        exportedAt: new Date().toISOString(),
        state: await readState(),
        users: (await pool.query("SELECT username,role,driver_id,created_at FROM users ORDER BY id")).rows,
      };
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="haullane-backup-${new Date().toISOString().slice(0, 10)}.json"`,
      });
      return res.end(JSON.stringify(dump, null, 2));
    }
    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { error: "server error" });
  }
});

console.log("HaulLane starting: connecting to PostgreSQL (Supabase)...");
init()
  .then(() => {
    console.log("Database connected, schema ready.");
    server.listen(PORT, HOST, () => {
      console.log(`HaulLane (PostgreSQL/Supabase) server: http://${HOST}:${PORT}`);
      console.log("Database: Supabase PostgreSQL via DATABASE_URL");
      if (!process.env.ADMIN_PASSWORD)
        console.log("WARNING: default demo passwords are active. Set ADMIN_PASSWORD etc. before the first run on a fresh database.");
    });
  })
  .catch(e => {
    console.error("Failed to connect to PostgreSQL / initialize schema:", e.message);
    console.error("Check DATABASE_URL (Supabase Session pooler URI) and that the project is not paused.");
    process.exit(1);
  });

import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { randomBytes, createHash } from "node:crypto";

const { Pool } = pg;
const app = express();
// Render sits behind one proxy hop; trust that hop for accurate client IP rate limiting.
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 10000);
const JWT_SECRET = process.env.JWT_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
const isProduction = process.env.NODE_ENV === "production";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../dist");

if (!JWT_SECRET) console.warn("JWT_SECRET is missing; authentication endpoints will be unavailable.");
if (!DATABASE_URL) console.warn("DATABASE_URL is missing; database endpoints will be unavailable.");

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: isProduction ? { rejectUnauthorized: false } : undefined,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === "https://gist-up.onrender.com") {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "16mb" }));
app.use(cookieParser());

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Please wait a little and try again." }
});

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Gisty AI is getting too many requests. Please wait a minute and try again." }
});
const imageLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Image generation is rate-limited. Please try again later." } });

function requireConfig(res) {
  if (!pool || !JWT_SECRET) {
    res.status(503).json({ error: "The Gist Up account service is not configured yet." });
    return false;
  }
  return true;
}

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    username: row.username || row.email?.split("@")[0] || "member",
    bio: row.bio || "",
    avatar_url: row.avatar_url || null,
    cover_url: row.cover_url || null,
    is_verified: row.is_verified === true,
    account_status: row.account_status || "active",
    account_status_reason: row.account_status_reason || "",
    account_status_action: row.account_status_action || "active",
    account_suspension_until: row.account_suspension_until || null,
    created_at: row.created_at
  };
}

function cleanUsername(value) {
  return String(value || "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 30);
}

async function availableUsername(base) {
  const root = cleanUsername(base).slice(0, 22) || "member";
  let candidate = root;
  let suffix = 1;
  while (true) {
    const found = await pool.query("SELECT 1 FROM users WHERE username = $1 LIMIT 1", [candidate]);
    if (!found.rowCount) return candidate;
    const tail = String(suffix++);
    candidate = root.slice(0, 30 - tail.length - 1) + "_" + tail;
  }
}

function createSession(res, user) {
  const token = jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: "7d", issuer: "gist-up" });
  res.cookie("gistup_session", token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? "none" : "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

async function authenticate(req, res, next) {
  if (!requireConfig(res)) return;
  const token = req.cookies?.gistup_session;
  if (!token) return res.status(401).json({ error: "Please log in to continue." });
  try {
    const payload = jwt.verify(token, JWT_SECRET, { issuer: "gist-up" });
    await pool.query(
      "UPDATE users SET account_status='active', account_status_action='restore', account_status_reason='', account_suspension_until=NULL, account_status_updated_at=NOW() WHERE id=$1 AND account_status='suspended' AND account_suspension_until IS NOT NULL AND account_suspension_until <= NOW()",
      [payload.sub]
    );
    const result = await pool.query(
      "SELECT id, email, full_name, username, bio, avatar_url, cover_url, is_verified, account_status, account_status_reason, account_status_action, account_suspension_until, created_at FROM users WHERE id = $1 LIMIT 1",
      [payload.sub]
    );
    if (!result.rowCount) return res.status(401).json({ error: "Your session is no longer valid. Please log in again." });
    req.user = publicUser(result.rows[0]);
    const allowedDuringRestriction = req.path === "/api/auth/me" || req.path === "/api/auth/logout" || req.path.startsWith("/api/account/appeals") || req.path.startsWith("/api/support");
    if ((req.user.account_status === "suspended" || req.user.account_status === "banned") && !allowedDuringRestriction) {
      return res.status(403).json({ error: "Your account is currently " + req.user.account_status + ". You can still submit an appeal or contact support.", accountStatus: req.user.account_status });
    }
    if (req.user.account_status === "restricted" && req.method !== "GET" && !allowedDuringRestriction) {
      return res.status(403).json({ error: "Some account features are temporarily restricted. Contact support or submit an appeal for a review.", accountStatus: "restricted" });
    }
    next();
  } catch {
    res.clearCookie("gistup_session", { httpOnly: true, secure: isProduction, sameSite: isProduction ? "none" : "lax", path: "/" });
    return res.status(401).json({ error: "Your session expired. Please log in again." });
  }
}

async function sendAppEmail({ to, subject, text }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.GISTUP_FROM_EMAIL;
  if (!apiKey) throw new Error("RESEND_API_KEY is not configured");
  if (!from) throw new Error("GISTUP_FROM_EMAIL is not configured");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, subject, text }),
    signal: AbortSignal.timeout(10000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Resend API error " + response.status + ": " + String(result.message || result.name || "email request failed").slice(0, 240));
  return result;
}

// Keep the existing call sites on one HTTPS-based mail adapter; no SMTP connection is used.
const mailTransport = {
  sendMail: ({ to, subject, text }) => sendAppEmail({ to, subject, text })
};

const messageEmailCooldown = new Map();
function canSendMessageEmail(userId) {
  const now = Date.now();
  const key = String(userId);
  const lastSent = messageEmailCooldown.get(key) || 0;
  if (now - lastSent < 15 * 60 * 1000) return false;
  messageEmailCooldown.set(key, now);
  if (messageEmailCooldown.size > 5000) {
    for (const [id, sentAt] of messageEmailCooldown) {
      if (now - sentAt > 60 * 60 * 1000) messageEmailCooldown.delete(id);
    }
  }
  return true;
}

app.post("/api/admin/email-test", authenticate, authLimiter, async (req, res) => {
  const adminEmail = String(process.env.GISTUP_ADMIN_EMAIL || "gistup.admin@gmail.com").trim().toLowerCase();
  if (req.user.email.toLowerCase() !== adminEmail) {
    return res.status(403).json({ error: "Administrator access is required." });
  }
  try {
    await mailTransport.sendMail({
      to: adminEmail,
      subject: "Gist-Up email setup test",
      text: "Your Gist-Up email connection is working through the Resend email API. This is a private test message sent to the administrator inbox."
    });
    return res.json({ ok: true, message: "A test email request was accepted by Resend for the administrator inbox." });
  } catch (error) {
    console.error("Admin email test failed:", error?.message || "unknown error");
    return res.status(502).json({ error: "Gist-Up could not send the test email. Check the Resend API key and verified sender settings." });
  }
});


const liveLimiter = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: "draft-7", legacyHeaders: false });
async function getLiveParticipant(sessionId, userId) {
  const result = await pool.query(
    `SELECT s.id, s.host_user_id, s.status, s.expires_at, p.joined_at
     FROM live_sessions s
     JOIN live_participants p ON p.session_id = s.id AND p.user_id = $2 AND p.left_at IS NULL
     WHERE s.id = $1 AND s.status = 'active' AND s.expires_at > NOW() LIMIT 1`,
    [sessionId, userId]
  );
  return result.rows[0] || null;
}
async function getLiveRoster(sessionId) {
  const result = await pool.query(
    `SELECT u.id, u.full_name, u.username, u.avatar_url
     FROM live_participants p JOIN users u ON u.id = p.user_id
     WHERE p.session_id = $1 AND p.left_at IS NULL
       AND p.last_seen_at > NOW() - INTERVAL '90 seconds'
     ORDER BY p.joined_at ASC`,
    [sessionId]
  );
  return result.rows;
}

app.post("/api/live/sessions", authenticate, liveLimiter, async (req, res) => {
  const title = String(req.body?.title || "").trim().slice(0, 100);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE live_sessions SET status = 'ended' WHERE host_user_id = $1 AND status = 'active'", [req.user.id]);
    const inviteCode = randomBytes(5).toString("hex").slice(0, 8).toUpperCase();
    const result = await client.query(
      "INSERT INTO live_sessions (host_user_id, title, invite_code, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '30 minutes') RETURNING id, title, invite_code, status, expires_at",
      [req.user.id, title || "Private Gist-Up Live", inviteCode]
    );
    const session = result.rows[0];
    await client.query("INSERT INTO live_participants (session_id, user_id) VALUES ($1, $2)", [session.id, req.user.id]);
    await client.query("COMMIT");
    res.status(201).json({ session, role: "host", participants: [{ id: req.user.id, full_name: req.user.full_name, username: req.user.username, avatar_url: req.user.avatar_url }] });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Live session create failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't start a private live session. Please try again." });
  } finally { client.release(); }
});

app.post("/api/live/sessions/join", authenticate, liveLimiter, async (req, res) => {
  const inviteCode = String(req.body?.inviteCode || "").trim().toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(inviteCode)) return res.status(400).json({ error: "Enter the 8-character invite code." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT id, host_user_id, title, status, expires_at FROM live_sessions WHERE invite_code = $1 AND status = 'active' AND expires_at > NOW() FOR UPDATE",
      [inviteCode]
    );
    if (!found.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "That invite code is invalid or expired." }); }
    const session = found.rows[0];
    if (String(session.host_user_id) === String(req.user.id)) { await client.query("ROLLBACK"); return res.status(400).json({ error: "The host is already in this room." }); }
    const existing = await client.query("SELECT left_at, (last_seen_at < NOW() - INTERVAL '90 seconds') AS stale FROM live_participants WHERE session_id = $1 AND user_id = $2", [session.id, req.user.id]);
    const count = await client.query("SELECT COUNT(*)::int AS count FROM live_participants WHERE session_id = $1 AND left_at IS NULL AND last_seen_at > NOW() - INTERVAL '90 seconds'", [session.id]);
    if ((!existing.rowCount || existing.rows[0].left_at || existing.rows[0].stale) && Number(count.rows[0].count) >= 4) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This private room is full. It supports up to 4 people." });
    }
    await client.query(
      `INSERT INTO live_participants (session_id, user_id) VALUES ($1, $2)
       ON CONFLICT (session_id, user_id) DO UPDATE SET joined_at = NOW(), last_seen_at = NOW(), left_at = NULL`,
      [session.id, req.user.id]
    );
    await client.query("COMMIT");
    const participants = await getLiveRoster(session.id);
    res.json({ session, role: "participant", participants });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Live session join failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't join that private session. Please try again." });
  } finally { client.release(); }
});


app.get("/api/live/sessions/:id/battle", authenticate, liveLimiter, async (req, res) => {
  try {
    const session = await getLiveParticipant(req.params.id, req.user.id);
    if (!session) return res.status(404).json({ error: "This private room is unavailable." });
    await pool.query("INSERT INTO live_battles (session_id) VALUES ($1) ON CONFLICT (session_id) DO NOTHING", [session.id]);
    await pool.query("UPDATE live_battles SET status = 'ended', updated_at = NOW() WHERE session_id = $1 AND status = 'live' AND ends_at <= NOW()", [session.id]);
    const result = await pool.query("SELECT session_id, status, purple_score, pink_score, started_at, ends_at FROM live_battles WHERE session_id = $1", [session.id]);
    const gifts = await pool.query("SELECT gift_type, COUNT(*)::int AS total FROM live_battle_gifts WHERE session_id = $1 GROUP BY gift_type", [session.id]);
    const recentGifts = await pool.query("SELECT g.gift_type, g.created_at, u.username FROM live_battle_gifts g JOIN users u ON u.id = g.sender_user_id WHERE g.session_id = $1 ORDER BY g.id DESC LIMIT 6", [session.id]);
    res.json({ battle: result.rows[0] || null, gifts: gifts.rows, recent_gifts: recentGifts.rows });
  } catch (error) {
    console.error("Battle state read failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't load the battle scoreboard." });
  }
});

app.post("/api/live/sessions/:id/battle/start", authenticate, liveLimiter, async (req, res) => {
  const duration = Math.min(180, Math.max(60, Number.parseInt(req.body?.durationSeconds || "180", 10) || 180));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await client.query("SELECT id, host_user_id FROM live_sessions WHERE id = $1 AND status = 'active' AND expires_at > NOW() FOR UPDATE", [req.params.id]);
    if (!session.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "This private room is unavailable." }); }
    if (String(session.rows[0].host_user_id) !== String(req.user.id)) { await client.query("ROLLBACK"); return res.status(403).json({ error: "Only the room host can start the battle." }); }
    const roster = await client.query("SELECT user_id FROM live_participants WHERE session_id = $1 AND left_at IS NULL AND last_seen_at > NOW() - INTERVAL '90 seconds' ORDER BY joined_at ASC", [req.params.id]);
    if (roster.rowCount !== 4) { await client.query("ROLLBACK"); return res.status(409).json({ error: "All four player slots must be filled before the battle starts." }); }
    await client.query("INSERT INTO live_battles (session_id) VALUES ($1) ON CONFLICT (session_id) DO NOTHING", [req.params.id]);
    const updated = await client.query("UPDATE live_battles SET status = 'live', purple_score = 0, pink_score = 0, started_at = NOW(), ends_at = NOW() + ($2::int * INTERVAL '1 second'), updated_at = NOW() WHERE session_id = $1 AND status <> 'live' RETURNING session_id, status, purple_score, pink_score, started_at, ends_at", [req.params.id, duration]);
    if (!updated.rowCount) { await client.query("ROLLBACK"); return res.status(409).json({ error: "A battle is already running in this room." }); }
    await client.query("COMMIT");
    res.json({ battle: updated.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Battle start failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't start the battle." });
  } finally { client.release(); }
});

app.post("/api/live/sessions/:id/battle/gift", authenticate, liveLimiter, async (req, res) => {
  const giftType = String(req.body?.giftType || "");
  const allowedGifts = ["heart", "rose", "star", "fire"];
  if (!allowedGifts.includes(giftType)) return res.status(400).json({ error: "Choose one of the available free gifts." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await client.query("SELECT id FROM live_sessions WHERE id = $1 AND status = 'active' AND expires_at > NOW()", [req.params.id]);
    if (!session.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "This private room is unavailable." }); }
    const member = await client.query("SELECT 1 FROM live_participants WHERE session_id = $1 AND user_id = $2 AND left_at IS NULL AND last_seen_at > NOW() - INTERVAL '90 seconds'", [req.params.id, req.user.id]);
    if (!member.rowCount) { await client.query("ROLLBACK"); return res.status(403).json({ error: "Join the battle room before sending a gift." }); }
    const battle = await client.query("SELECT status, ends_at FROM live_battles WHERE session_id = $1 FOR UPDATE", [req.params.id]);
    if (!battle.rowCount || battle.rows[0].status !== "live" || new Date(battle.rows[0].ends_at) <= new Date()) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Free gifts are available while the battle is live." }); }
    const recent = await client.query("SELECT 1 FROM live_battle_gifts WHERE session_id = $1 AND sender_user_id = $2 AND created_at > NOW() - INTERVAL '2 seconds' LIMIT 1", [req.params.id, req.user.id]);
    if (recent.rowCount) { await client.query("ROLLBACK"); return res.status(429).json({ error: "Please wait a moment before sending another gift." }); }
    await client.query("INSERT INTO live_battle_gifts (session_id, sender_user_id, gift_type) VALUES ($1, $2, $3)", [req.params.id, req.user.id, giftType]);
    const gifts = await client.query("SELECT gift_type, COUNT(*)::int AS total FROM live_battle_gifts WHERE session_id = $1 GROUP BY gift_type", [req.params.id]);
    const recentGifts = await client.query("SELECT g.gift_type, g.created_at, u.username FROM live_battle_gifts g JOIN users u ON u.id = g.sender_user_id WHERE g.session_id = $1 ORDER BY g.id DESC LIMIT 6", [req.params.id]);
    await client.query("COMMIT");
    res.json({ gifts: gifts.rows, recent_gifts: recentGifts.rows });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Battle gift failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't send the free gift." });
  } finally { client.release(); }
});

app.post("/api/live/sessions/:id/battle/like", authenticate, liveLimiter, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await client.query("SELECT id FROM live_sessions WHERE id = $1 AND status = 'active' AND expires_at > NOW()", [req.params.id]);
    if (!session.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "This private room is unavailable." }); }
    const roster = await client.query("SELECT user_id FROM live_participants WHERE session_id = $1 AND left_at IS NULL AND last_seen_at > NOW() - INTERVAL '90 seconds' ORDER BY joined_at ASC", [req.params.id]);
    const index = roster.rows.findIndex(row => String(row.user_id) === String(req.user.id));
    if (index < 0) { await client.query("ROLLBACK"); return res.status(403).json({ error: "Join the room before sending a team point." }); }
    await client.query("INSERT INTO live_battles (session_id) VALUES ($1) ON CONFLICT (session_id) DO NOTHING", [req.params.id]);
    const battle = await client.query("SELECT status, purple_score, pink_score, ends_at FROM live_battles WHERE session_id = $1 FOR UPDATE", [req.params.id]);
    if (!battle.rowCount || battle.rows[0].status !== "live" || new Date(battle.rows[0].ends_at) <= new Date()) { await client.query("ROLLBACK"); return res.status(409).json({ error: "The battle is not currently running." }); }
    const recent = await client.query("SELECT 1 FROM live_battle_points WHERE session_id = $1 AND user_id = $2 AND created_at > NOW() - INTERVAL '1 second' LIMIT 1", [req.params.id, req.user.id]);
    if (recent.rowCount) { await client.query("ROLLBACK"); return res.status(429).json({ error: "Wait a moment before sending another point." }); }
    await client.query("INSERT INTO live_battle_points (session_id, user_id) VALUES ($1, $2)", [req.params.id, req.user.id]);
    const teamColumn = index < 2 ? "purple_score" : "pink_score";
    const updated = await client.query("UPDATE live_battles SET " + teamColumn + " = " + teamColumn + " + 1, updated_at = NOW() WHERE session_id = $1 AND status = 'live' RETURNING session_id, status, purple_score, pink_score, started_at, ends_at", [req.params.id]);
    await client.query("COMMIT");
    res.json({ battle: updated.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Battle point failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't add the team point." });
  } finally { client.release(); }
});

app.get("/api/live/sessions/:id/signals", authenticate, liveLimiter, async (req, res) => {
  try {
    const session = await getLiveParticipant(req.params.id, req.user.id);
    if (!session) return res.status(404).json({ error: "This private live session has ended or is unavailable." });
    await pool.query(
      "UPDATE live_participants SET last_seen_at = NOW() WHERE session_id = $1 AND user_id = $2 AND left_at IS NULL",
      [session.id, req.user.id]
    );
    await pool.query(
      `UPDATE live_sessions s SET status = 'ended'
       WHERE s.id = $1 AND s.status = 'active'
         AND EXISTS (
           SELECT 1 FROM live_participants p
           WHERE p.session_id = s.id AND p.user_id = s.host_user_id
             AND p.left_at IS NULL AND p.last_seen_at < NOW() - INTERVAL '90 seconds'
         )`,
      [session.id]
    );
    await pool.query(
      "UPDATE live_participants SET left_at = NOW() WHERE session_id = $1 AND left_at IS NULL AND last_seen_at < NOW() - INTERVAL '90 seconds'",
      [session.id]
    );
    const refreshedSession = await getLiveParticipant(req.params.id, req.user.id);
    if (!refreshedSession) return res.status(410).json({ error: "The host has left or this private room has expired." });
    const after = Math.max(0, Number.parseInt(req.query.after || "0", 10) || 0);
    const [signals, participants] = await Promise.all([
      pool.query(
        "SELECT id, sender_user_id, signal_type, payload FROM live_signals WHERE session_id = $1 AND recipient_user_id = $2 AND created_at >= $3 AND id > $4 ORDER BY id ASC LIMIT 100",
        [session.id, req.user.id, session.joined_at, after]
      ),
      getLiveRoster(session.id)
    ]);
    res.json({ signals: signals.rows, participants, status: session.status });
  } catch (error) {
    console.error("Live signal poll failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't check the private connection." });
  }
});

app.post("/api/live/sessions/:id/signals", authenticate, liveLimiter, async (req, res) => {
  const signalType = String(req.body?.type || "");
  const allowed = ["offer", "answer", "ice"];
  const payload = req.body?.payload;
  const recipientUserId = String(req.body?.recipientUserId || "");
  if (!allowed.includes(signalType)) return res.status(400).json({ error: "Unsupported connection signal." });
  if (!/^\d+$/.test(recipientUserId) || !payload || typeof payload !== "object" || JSON.stringify(payload).length > 100000) {
    return res.status(400).json({ error: "Invalid private connection signal." });
  }
  try {
    const session = await getLiveParticipant(req.params.id, req.user.id);
    if (!session) return res.status(404).json({ error: "This private live session has ended or is unavailable." });
    const recipient = await pool.query(
      "SELECT 1 FROM live_participants WHERE session_id = $1 AND user_id = $2 AND left_at IS NULL LIMIT 1",
      [session.id, recipientUserId]
    );
    if (!recipient.rowCount || String(recipientUserId) === String(req.user.id)) return res.status(403).json({ error: "That participant is not available in this room." });
    const result = await pool.query(
      "INSERT INTO live_signals (session_id, sender_user_id, recipient_user_id, signal_type, payload) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id",
      [session.id, req.user.id, recipientUserId, signalType, JSON.stringify(payload)]
    );
    res.status(201).json({ ok: true, id: result.rows[0].id });
  } catch (error) {
    console.error("Live signal send failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't send the private connection signal." });
  }
});

app.delete("/api/live/sessions/:id/participants/me", authenticate, liveLimiter, async (req, res) => {
  try {
    const result = await pool.query(
      "UPDATE live_participants SET left_at = NOW() WHERE session_id = $1 AND user_id = $2 AND left_at IS NULL RETURNING session_id",
      [req.params.id, req.user.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "You are no longer in this private room." });
    if (String((await pool.query("SELECT host_user_id FROM live_sessions WHERE id = $1", [req.params.id])).rows[0]?.host_user_id) === String(req.user.id)) {
      await pool.query("UPDATE live_sessions SET status = 'ended' WHERE id = $1 AND status = 'active'", [req.params.id]);
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("Live participant leave failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't leave the private room cleanly." });
  }
});

app.delete("/api/live/sessions/:id", authenticate, liveLimiter, async (req, res) => {
  try {
    const result = await pool.query(
      "UPDATE live_sessions SET status = 'ended' WHERE id = $1 AND host_user_id = $2 AND status = 'active' RETURNING id",
      [req.params.id, req.user.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "This live session is already ended or unavailable." });
    await pool.query("UPDATE live_participants SET left_at = NOW() WHERE session_id = $1 AND left_at IS NULL", [req.params.id]);
    res.json({ ok: true });
  } catch (error) {
    console.error("Live session end failed:", error?.message || "unknown error");
    res.status(500).json({ error: "Couldn't end the private live session." });
  }
});


const LIVE_RULES_VERSION = "2026-11-13";
async function getPublicLiveRoom(roomId) {
  const result = await pool.query(
    "SELECT r.*, u.full_name AS host_name, u.username AS host_username, u.avatar_url AS host_avatar FROM public_live_rooms r JOIN users u ON u.id = r.host_user_id WHERE r.id = $1 AND r.status = 'active' AND r.last_seen_at > NOW() - INTERVAL '45 seconds' LIMIT 1",
    [roomId]
  );
  return result.rows[0] || null;
}
async function getPublicLiveViewers(roomId) {
  const result = await pool.query(
    `SELECT v.user_id AS id, u.full_name, u.username, u.avatar_url
     FROM public_live_viewers v JOIN users u ON u.id = v.user_id
     WHERE v.room_id = $1 AND v.removed_at IS NULL AND v.last_seen_at > NOW() - INTERVAL '45 seconds'
     ORDER BY v.joined_at ASC`, [roomId]
  );
  return result.rows;
}
app.get("/api/live/eligibility", authenticate, async (req, res) => {
  try {
    const result = await pool.query("SELECT live_host_eligible, live_age_checked_at, live_rules_version, live_rules_accepted_at FROM users WHERE id = $1", [req.user.id]);
    const row = result.rows[0];
    res.json({ eligibility: { eligible: row?.live_host_eligible === true && row?.live_rules_version === LIVE_RULES_VERSION && Boolean(row?.live_rules_accepted_at), age_blocked: row?.live_host_eligible === false && Boolean(row?.live_age_checked_at) } });
  } catch (error) { console.error("Live eligibility lookup failed:", error?.message || error); res.status(500).json({ error: "Couldn't check Live eligibility." }); }
});
app.post("/api/live/eligibility", authenticate, liveLimiter, async (req, res) => {
  const dob = String(req.body?.dateOfBirth || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || req.body?.acceptedRules !== true) return res.status(400).json({ error: "Enter a valid date and accept the Live Rules." });
  const [y, m, d] = dob.split("-").map(Number);
  const birth = new Date(Date.UTC(y, m - 1, d)); const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (birth.getUTCFullYear() !== y || birth.getUTCMonth() !== m - 1 || birth.getUTCDate() !== d || birth > today) return res.status(400).json({ error: "Enter a real date that is not in the future." });
  let age = today.getUTCFullYear() - y;
  if (today.getUTCMonth() < m - 1 || (today.getUTCMonth() === m - 1 && today.getUTCDate() < d)) age--;
  const eligible = age >= 18;
  try {
    const old = await pool.query("SELECT live_age_checked_at, live_host_eligible FROM users WHERE id = $1", [req.user.id]);
    if (!old.rowCount) return res.status(404).json({ error: "Account not found." });
    if (old.rows[0].live_age_checked_at && old.rows[0].live_host_eligible === false) return res.status(403).json({ error: "Public Live hosting is unavailable for this account. Contact Gist-Up support if this check was incorrect." });
    await pool.query("UPDATE users SET live_host_eligible = $1, live_age_checked_at = NOW(), live_rules_version = $2, live_rules_accepted_at = NOW() WHERE id = $3", [eligible, LIVE_RULES_VERSION, req.user.id]);
    res.json({ eligibility: { eligible, age_blocked: !eligible } });
  } catch (error) { console.error("Live eligibility save failed:", error?.message || error); res.status(500).json({ error: "Couldn't save Live eligibility." }); }
});
app.get("/api/public-live", authenticate, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT r.id, r.title, r.created_at, u.full_name AS host_name, u.username AS host_username,
      (SELECT COUNT(*)::int FROM public_live_viewers v WHERE v.room_id = r.id AND v.removed_at IS NULL AND v.last_seen_at > NOW() - INTERVAL '45 seconds') AS viewer_count
      FROM public_live_rooms r JOIN users u ON u.id = r.host_user_id WHERE r.status = 'active' AND r.last_seen_at > NOW() - INTERVAL '45 seconds' ORDER BY r.created_at DESC LIMIT 30`);
    res.json({ rooms: result.rows });
  } catch (error) { console.error("Public Live list failed:", error?.message || error); res.status(500).json({ error: "Couldn't load Live broadcasts." }); }
});
app.post("/api/public-live", authenticate, liveLimiter, async (req, res) => {
  const title = String(req.body?.title || "").trim().slice(0, 100) || "Gist-Up Live";
  try {
    const check = await pool.query("SELECT live_host_eligible, live_rules_version, live_rules_accepted_at FROM users WHERE id = $1", [req.user.id]);
    const row = check.rows[0];
    if (!row || row.live_host_eligible !== true || row.live_rules_version !== LIVE_RULES_VERSION || !row.live_rules_accepted_at) return res.status(403).json({ error: "Public Live hosting requires an 18+ eligibility check and acceptance of the current Live Rules." });
    await pool.query("UPDATE public_live_rooms SET status='ended', ended_at=NOW() WHERE host_user_id=$1 AND status='active' AND last_seen_at < NOW() - INTERVAL '45 seconds'", [req.user.id]);
    const active = await pool.query("SELECT id FROM public_live_rooms WHERE host_user_id = $1 AND status = 'active'", [req.user.id]);
    if (active.rowCount) return res.status(409).json({ error: "You already have an active public broadcast." });
    const result = await pool.query("INSERT INTO public_live_rooms (host_user_id, title) VALUES ($1, $2) RETURNING id, title, status, created_at", [req.user.id, title]);
    res.status(201).json({ room: result.rows[0], role: "host" });
  } catch (error) { console.error("Public Live start failed:", error?.message || error); res.status(500).json({ error: "Couldn't start public Live." }); }
});
app.post("/api/public-live/:id/join", authenticate, liveLimiter, async (req, res) => {
  try {
    const room = await getPublicLiveRoom(req.params.id);
    if (!room) return res.status(404).json({ error: "This broadcast has ended." });
    if (String(room.host_user_id) === String(req.user.id)) return res.status(400).json({ error: "You are hosting this broadcast." });
    const old = await pool.query("SELECT removed_at FROM public_live_viewers WHERE room_id = $1 AND user_id = $2", [room.id, req.user.id]);
    if (old.rows[0]?.removed_at) return res.status(403).json({ error: "The host removed you from this broadcast." });
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM public_live_viewers WHERE room_id = $1 AND removed_at IS NULL AND last_seen_at > NOW() - INTERVAL '45 seconds'", [room.id]);
    if (!old.rowCount && count.rows[0].count >= 4) return res.status(409).json({ error: "This free test broadcast is full (4 viewers)." });
    await pool.query("INSERT INTO public_live_viewers (room_id, user_id) VALUES ($1, $2) ON CONFLICT (room_id,user_id) DO UPDATE SET joined_at=NOW(),last_seen_at=NOW()", [room.id, req.user.id]);
    res.json({ room: { id: room.id, title: room.title, host_user_id: room.host_user_id, host_name: room.host_name }, role: "viewer" });
  } catch (error) { console.error("Public Live join failed:", error?.message || error); res.status(500).json({ error: "Couldn't join this broadcast." }); }
});
app.get("/api/public-live/:id/state", authenticate, liveLimiter, async (req, res) => {
  try {
    const room = await getPublicLiveRoom(req.params.id);
    if (!room) return res.status(404).json({ error: "This broadcast has ended." });
    const host = String(room.host_user_id) === String(req.user.id);
    if (host) await pool.query("UPDATE public_live_rooms SET last_seen_at = NOW() WHERE id = $1", [room.id]);
    if (!host) {
      const active = await pool.query("UPDATE public_live_viewers SET last_seen_at=NOW() WHERE room_id=$1 AND user_id=$2 AND removed_at IS NULL RETURNING user_id", [room.id, req.user.id]);
      if (!active.rowCount) return res.status(403).json({ error: "You are not an active viewer." });
    }
    const [viewers, messages, signals, likes] = await Promise.all([
      getPublicLiveViewers(room.id),
      pool.query("SELECT m.id,m.message_type,m.body,m.created_at,u.id AS user_id,u.full_name,u.username FROM public_live_messages m JOIN users u ON u.id=m.user_id WHERE m.room_id=$1 AND m.id>$2 ORDER BY m.id LIMIT 80", [room.id, Math.max(0,Number(req.query.afterMessage)||0)]),
      pool.query("SELECT id,sender_user_id,signal_type,payload FROM public_live_signals WHERE room_id=$1 AND recipient_user_id=$2 AND id>$3 ORDER BY id LIMIT 100", [room.id, req.user.id, Math.max(0,Number(req.query.afterSignal)||0)]),
      pool.query("SELECT COALESCE(SUM(like_count),0)::int AS likes_count FROM public_live_likes WHERE room_id=$1", [room.id])
    ]);
    res.json({ room: { id: room.id,title: room.title,host_user_id: room.host_user_id,host_name: room.host_name,comments_enabled: room.comments_enabled }, viewers, messages: messages.rows, signals: signals.rows, likes_count: likes.rows[0]?.likes_count || 0 });
  } catch (error) { console.error("Public Live state failed:", error?.message || error); res.status(500).json({ error: "Couldn't refresh the broadcast." }); }
});
app.post("/api/public-live/:id/signals", authenticate, liveLimiter, async (req, res) => {
  const type = String(req.body?.type || ""), target = String(req.body?.recipientUserId || ""), payload = req.body?.payload;
  if (!["offer","answer","ice"].includes(type) || !/^\d+$/.test(target) || !payload || typeof payload !== "object" || JSON.stringify(payload).length > 100000) return res.status(400).json({ error: "Invalid Live connection signal." });
  try {
    const room = await getPublicLiveRoom(req.params.id); if (!room) return res.status(404).json({ error: "Broadcast ended." });
    const host = String(room.host_user_id) === String(req.user.id);
    const active = host ? true : (await pool.query("SELECT 1 FROM public_live_viewers WHERE room_id=$1 AND user_id=$2 AND removed_at IS NULL", [room.id,req.user.id])).rowCount > 0;
    if (!active) return res.status(403).json({ error: "You are not in this broadcast." });
    const targetOk = target === String(room.host_user_id) ? !host : host && (await pool.query("SELECT 1 FROM public_live_viewers WHERE room_id=$1 AND user_id=$2 AND removed_at IS NULL", [room.id,target])).rowCount > 0;
    if (!targetOk || target === String(req.user.id)) return res.status(403).json({ error: "That viewer is not available." });
    const result = await pool.query("INSERT INTO public_live_signals (room_id,sender_user_id,recipient_user_id,signal_type,payload) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id", [room.id,req.user.id,target,type,JSON.stringify(payload)]);
    res.status(201).json({ id: result.rows[0].id });
  } catch (error) { console.error("Public Live signal failed:", error?.message || error); res.status(500).json({ error: "Couldn't send video signal." }); }
});
app.post("/api/public-live/:id/messages", authenticate, liveLimiter, async (req, res) => {
  const type=String(req.body?.type||"comment"), body=String(req.body?.body||"").trim();
  if (!["comment","reaction"].includes(type)||!body||body.length>300) return res.status(400).json({error:"Enter a valid comment or reaction."});
  try {
    const room=await getPublicLiveRoom(req.params.id); if(!room)return res.status(404).json({error:"Broadcast ended."});
    const host=String(room.host_user_id)===String(req.user.id);
    const member=host||(await pool.query("SELECT 1 FROM public_live_viewers WHERE room_id=$1 AND user_id=$2 AND removed_at IS NULL",[room.id,req.user.id])).rowCount>0;
    if(!member)return res.status(403).json({error:"Join the broadcast first."});
    if(type==="comment"&&!room.comments_enabled)return res.status(403).json({error:"Comments are paused by the host."});
    const result=await pool.query("INSERT INTO public_live_messages (room_id,user_id,message_type,body) VALUES ($1,$2,$3,$4) RETURNING id,message_type,body,created_at",[room.id,req.user.id,type,body]);
    res.status(201).json({message:{...result.rows[0],user_id:req.user.id,full_name:req.user.full_name,username:req.user.username}});
  } catch(error){console.error("Public Live message failed:",error?.message||error);res.status(500).json({error:"Couldn't send that interaction."});}
});
app.post("/api/public-live/:id/likes", authenticate, liveLimiter, async (req,res)=>{
  try{
    const room=await getPublicLiveRoom(req.params.id);
    if(!room)return res.status(404).json({error:"Broadcast ended."});
    const host=String(room.host_user_id)===String(req.user.id);
    const member=host||(await pool.query("SELECT 1 FROM public_live_viewers WHERE room_id=$1 AND user_id=$2 AND removed_at IS NULL",[room.id,req.user.id])).rowCount>0;
    if(!member)return res.status(403).json({error:"Join the broadcast before liking."});
    await pool.query("INSERT INTO public_live_likes (room_id,user_id,like_count,updated_at) VALUES ($1,$2,1,NOW()) ON CONFLICT (room_id,user_id) DO UPDATE SET like_count=public_live_likes.like_count+1,updated_at=NOW()",[room.id,req.user.id]);
    const count=await pool.query("SELECT COALESCE(SUM(like_count),0)::int AS likes_count FROM public_live_likes WHERE room_id=$1",[room.id]);
    res.status(201).json({likes_count:count.rows[0]?.likes_count||0});
  }catch(error){console.error("Public Live like failed:",error?.message||error);res.status(500).json({error:"Couldn't send your like."});}
});
app.post("/api/public-live/:id/moderation", authenticate, liveLimiter, async (req,res)=>{
  const action=String(req.body?.action||""), target=String(req.body?.userId||"");
  try{
    const room=await getPublicLiveRoom(req.params.id);
    if(!room||String(room.host_user_id)!==String(req.user.id))return res.status(403).json({error:"Only the host can moderate this broadcast."});
    if(action==="comments"){const enabled=req.body?.enabled===true;await pool.query("UPDATE public_live_rooms SET comments_enabled=$1 WHERE id=$2",[enabled,room.id]);return res.json({ok:true,comments_enabled:enabled});}
    if(action==="remove"&&/^\d+$/.test(target)&&target!==String(req.user.id)){const result=await pool.query("UPDATE public_live_viewers SET removed_at=NOW() WHERE room_id=$1 AND user_id=$2 AND removed_at IS NULL RETURNING user_id",[room.id,target]);if(!result.rowCount)return res.status(404).json({error:"Viewer not found."});return res.json({ok:true});}
    res.status(400).json({error:"Unsupported moderation action."});
  }catch(error){console.error("Public Live moderation failed:",error?.message||error);res.status(500).json({error:"Moderation action failed."});}
});
app.delete("/api/public-live/:id", authenticate, liveLimiter, async (req,res)=>{
  try{const result=await pool.query("UPDATE public_live_rooms SET status='ended',ended_at=NOW() WHERE id=$1 AND host_user_id=$2 AND status='active' RETURNING id",[req.params.id,req.user.id]);if(!result.rowCount)return res.status(404).json({error:"Broadcast already ended."});res.json({ok:true});}
  catch(error){console.error("Public Live end failed:",error?.message||error);res.status(500).json({error:"Couldn't end broadcast."});}
});
app.delete("/api/public-live/:id/leave", authenticate, liveLimiter, async (req,res)=>{
  try{await pool.query("UPDATE public_live_viewers SET last_seen_at=NOW()-INTERVAL '2 minutes' WHERE room_id=$1 AND user_id=$2",[req.params.id,req.user.id]);res.json({ok:true});}
  catch(error){res.status(500).json({error:"Couldn't leave broadcast."});}
});
app.get("/api/health", async (_req, res) => {
  let database = "not configured";
  if (pool) {
    try {
      await pool.query("SELECT 1");
      database = "connected";
    } catch {
      database = "error";
    }
  }
  res.status(database === "error" ? 503 : 200).json({
    status: database === "error" ? "degraded" : "ok",
    service: "Gist Up API",
    database
  });
});


app.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
  if (!requireConfig(res)) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  const genericMessage = "If an account exists for that email, a password reset link will be sent shortly.";
  try {
    const found = await pool.query("SELECT id, full_name FROM users WHERE email = $1 LIMIT 1", [email]);
    if (found.rowCount) {
      const rawToken = randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
      await pool.query(
        "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 minutes')",
        [found.rows[0].id, tokenHash]
      );
      const webUrl = String(process.env.GISTUP_WEB_URL || "https://gist-up.onrender.com").replace(/\/$/, "");
      const resetUrl = webUrl + "/?reset=" + encodeURIComponent(rawToken);
      try {
        await sendAppEmail({
          to: email,
          subject: "Reset your Gist-Up password",
          text: "Hello " + (found.rows[0].full_name || "there") + ",\n\nWe received a request to reset your Gist-Up password. Use the secure link below within 30 minutes:\n\n" + resetUrl + "\n\nIf you did not request this, you can ignore this email. Your password will not change.\n\nFor your security, never share this link with anyone."
        });
      } catch (emailError) {
        console.error("Password reset email could not be sent:", emailError?.message || "unknown error");
      }
    }
    return res.json({ ok: true, message: genericMessage });
  } catch (error) {
    console.error("Password reset request failed:", error?.message || "unknown error");
    return res.json({ ok: true, message: genericMessage });
  }
});

app.post("/api/auth/reset-password", authLimiter, async (req, res) => {
  if (!requireConfig(res)) return;
  const token = String(req.body?.token || "");
  const newPassword = String(req.body?.newPassword || "");
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({ error: "This reset link is invalid or has expired. Request a new one." });
  if (newPassword.length < 8 || newPassword.length > 128) return res.status(400).json({ error: "Your new password must be between 8 and 128 characters." });
  try {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        "SELECT id, user_id FROM password_reset_tokens WHERE token_hash = $1 AND expires_at > NOW() AND used_at IS NULL FOR UPDATE",
        [tokenHash]
      );
      if (!found.rowCount) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "This reset link is invalid or has expired. Request a new one." });
      }
      const passwordHash = await bcrypt.hash(newPassword, 12);
      await client.query("UPDATE users SET password_hash = $1 WHERE id = $2", [passwordHash, found.rows[0].user_id]);
      await client.query("UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL", [found.rows[0].user_id]);
      await client.query("COMMIT");
      return res.json({ ok: true, message: "Your password has been reset. You can now log in." });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Password reset failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't reset your password right now. Please try again." });
  }
});

app.post("/api/auth/signup", authLimiter, async (req, res) => {
  if (!requireConfig(res)) return;
  const fullName = String(req.body?.fullName || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (fullName.length < 2 || fullName.length > 80) return res.status(400).json({ error: "Enter a name between 2 and 80 characters." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: "Your password must be between 8 and 128 characters." });
  try {
    const existing = await pool.query("SELECT id FROM users WHERE email = $1 LIMIT 1", [email]);
    if (existing.rowCount) return res.status(409).json({ error: "An account with this email already exists. Log in instead." });
    const passwordHash = await bcrypt.hash(password, 12);
    const username = await availableUsername(email.split("@")[0]);
    const result = await pool.query(
      "INSERT INTO users (full_name, email, password_hash, username, email_verified) VALUES ($1, $2, $3, $4, FALSE) RETURNING id, email, full_name",
      [fullName, email, passwordHash, username]
    );
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await pool.query(
      "INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 minutes')",
      [result.rows[0].id, tokenHash]
    );
    const webUrl = String(process.env.GISTUP_WEB_URL || "https://gist-up.onrender.com").replace(/\/$/, "");
    const verifyUrl = webUrl + "/?verify=" + encodeURIComponent(rawToken);
    try {
      await sendAppEmail({
        to: email,
        subject: "Verify your Gist-Up email",
        text: "Hello " + (result.rows[0].full_name || "there") + ",\n\nWelcome to Gist-Up. Confirm your email address using the secure link below within 30 minutes:\n\n" + verifyUrl + "\n\nThis link can only be used once. If you did not create this account, you can ignore this email."
      });
    } catch (emailError) {
      console.error("Signup verification email could not be sent:", emailError?.message || "unknown error");
      return res.status(503).json({ error: "Your account is saved but the verification email could not be sent. Check the email address and use Resend verification to try again." });
    }
    return res.status(201).json({ ok: true, verificationRequired: true, message: "Check your inbox for a verification link. It expires in 30 minutes." });
  } catch (error) {
    console.error("Signup failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't create your account right now. Please try again." });
  }
});

app.post("/api/auth/verify-email", authLimiter, async (req, res) => {
  if (!requireConfig(res)) return;
  const token = String(req.body?.token || "");
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({ error: "This verification link is invalid or has expired. Request a new one." });
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT id, user_id FROM email_verification_tokens WHERE token_hash=$1 AND expires_at>NOW() AND used_at IS NULL FOR UPDATE",
      [tokenHash]
    );
    if (!found.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "This verification link is invalid, expired, or already used. Request a new one." });
    }
    await client.query("UPDATE users SET email_verified=TRUE WHERE id=$1", [found.rows[0].user_id]);
    await client.query("UPDATE email_verification_tokens SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL", [found.rows[0].user_id]);
    await client.query("COMMIT");
    return res.json({ ok: true, message: "Your email is verified. You can now log in to Gist-Up." });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Email verification failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't verify your email right now. Please try again." });
  } finally {
    client.release();
  }
});

app.post("/api/auth/resend-verification", authLimiter, async (req, res) => {
  if (!requireConfig(res)) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  const genericMessage = "If an unverified account exists for that email, a new verification link will be sent.";
  try {
    const found = await pool.query("SELECT id, full_name FROM users WHERE email=$1 AND email_verified=FALSE LIMIT 1", [email]);
    if (found.rowCount) {
      const rawToken = randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
      await pool.query("UPDATE email_verification_tokens SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL", [found.rows[0].id]);
      await pool.query(
        "INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1,$2,NOW()+INTERVAL '30 minutes')",
        [found.rows[0].id, tokenHash]
      );
      const webUrl = String(process.env.GISTUP_WEB_URL || "https://gist-up.onrender.com").replace(/\/$/, "");
      const verifyUrl = webUrl + "/?verify=" + encodeURIComponent(rawToken);
      await sendAppEmail({
        to: email,
        subject: "Your Gist-Up verification link",
        text: "Hello " + (found.rows[0].full_name || "there") + ",\n\nUse this secure link to verify your Gist-Up email address within 30 minutes:\n\n" + verifyUrl + "\n\nThis link can only be used once."
      });
    }
    return res.json({ ok: true, message: genericMessage });
  } catch (error) {
    console.error("Verification resend failed:", error?.message || "unknown error");
    return res.status(503).json({ error: "We couldn't send a verification email right now. Please try again later." });
  }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  if (!requireConfig(res)) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!email || !password) return res.status(400).json({ error: "Enter your email address and password." });
  try {
    const result = await pool.query(
      "SELECT id, email, full_name, username, bio, avatar_url, password_hash, email_verified, account_status, account_status_reason, account_status_action, account_suspension_until, created_at FROM users WHERE email = $1 LIMIT 1",
      [email]
    );
    const row = result.rows[0];
    if (!row || !(await bcrypt.compare(password, row.password_hash))) {
      return res.status(401).json({ error: "The email or password is incorrect." });
    }
    if (row.email_verified === false) {
      return res.status(403).json({ error: "Please verify your email before logging in. Use Resend verification to get a new link." });
    }
    const user = publicUser(row);
    createSession(res, user);
    return res.json({ user });
  } catch (error) {
    console.error("Login failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't log you in right now. Please try again." });
  }
});

app.get("/api/settings", authenticate, async (req, res) => {
  try {
    const result = await pool.query("SELECT preferences FROM user_settings WHERE user_id = $1 LIMIT 1", [req.user.id]);
    return res.json({ settings: result.rows[0]?.preferences || {} });
  } catch (error) {
    console.error("Settings fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load your settings right now." });
  }
});

app.patch("/api/settings", authenticate, async (req, res) => {
  const allowed = ["darkMode", "notificationsFollowers", "notificationsEngagement", "notificationsMessages", "notificationsCommunities"];
  const updates = {};
  for (const key of allowed) {
    if (typeof req.body?.[key] === "boolean") updates[key] = req.body[key];
  }
  if (!Object.keys(updates).length) return res.status(400).json({ error: "Choose a valid setting to update." });
  try {
    const result = await pool.query(
      `INSERT INTO user_settings (user_id, preferences) VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET preferences = user_settings.preferences || EXCLUDED.preferences, updated_at = NOW()
       RETURNING preferences`,
      [req.user.id, JSON.stringify(updates)]
    );
    return res.json({ settings: result.rows[0].preferences });
  } catch (error) {
    console.error("Settings update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't save this setting right now." });
  }
});

app.post("/api/auth/change-password", authenticate, authLimiter, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || "");
  const newPassword = String(req.body?.newPassword || "");
  if (!currentPassword || !newPassword) return res.status(400).json({ error: "Enter your current password and a new password." });
  if (newPassword.length < 8 || newPassword.length > 128) return res.status(400).json({ error: "Your new password must be between 8 and 128 characters." });
  if (currentPassword === newPassword) return res.status(400).json({ error: "Choose a new password different from your current one." });
  try {
    const result = await pool.query("SELECT password_hash FROM users WHERE id = $1 LIMIT 1", [req.user.id]);
    if (!result.rowCount || !(await bcrypt.compare(currentPassword, result.rows[0].password_hash))) {
      return res.status(400).json({ error: "Your current password is incorrect." });
    }
    const passwordHash = await bcrypt.hash(newPassword, 12);
    await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [passwordHash, req.user.id]);
    return res.json({ ok: true, message: "Your password has been updated." });
  } catch (error) {
    console.error("Password update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update your password right now." });
  }
});

app.get("/api/account/export", authenticate, async (req, res) => {
  try {
    const [profile, posts, likes, saved, comments] = await Promise.all([
      pool.query("SELECT id, email, full_name, username, bio, avatar_url, created_at FROM users WHERE id = $1", [req.user.id]),
      pool.query("SELECT id, content, created_at FROM posts WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id]),
      pool.query("SELECT post_id, created_at FROM post_likes WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id]),
      pool.query("SELECT post_id, created_at FROM saved_posts WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id]),
      pool.query("SELECT id, post_id, content, created_at FROM post_comments WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id])
    ]);
    return res.json({
      exportedAt: new Date().toISOString(),
      profile: profile.rows[0] || null,
      posts: posts.rows,
      likes: likes.rows,
      savedPosts: saved.rows,
      comments: comments.rows
    });
  } catch (error) {
    console.error("Account export failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't export your information right now." });
  }
});

app.get("/api/profile/me", authenticate, async (req, res) => {
  try {
    const counts = await pool.query(
      "SELECT (SELECT COUNT(*)::int FROM user_follows WHERE followed_id = $1) AS followers_count, (SELECT COUNT(*)::int FROM user_follows WHERE follower_id = $1) AS following_count",
      [req.user.id]
    );
    return res.json({ profile: req.user, followersCount: counts.rows[0].followers_count, followingCount: counts.rows[0].following_count });
  } catch (error) {
    console.error("Profile counts fetch failed:", error?.message || "unknown error");
    return res.json({ profile: req.user, followersCount: 0, followingCount: 0 });
  }
});

app.patch("/api/profile/me", authenticate, async (req, res) => {
  const fullName = String(req.body?.fullName || "").trim();
  const username = cleanUsername(req.body?.username);
  const bio = String(req.body?.bio || "").trim();
  const avatarUrl = req.body?.avatarUrl === undefined ? undefined : (req.body.avatarUrl === null ? null : String(req.body.avatarUrl));
  const coverUrl = req.body?.coverUrl === undefined ? undefined : (req.body.coverUrl === null ? null : String(req.body.coverUrl));
  if (fullName.length < 2 || fullName.length > 80) {
    return res.status(400).json({ error: "Display name must be between 2 and 80 characters." });
  }
  if (!/^[a-z0-9_]{3,30}$/.test(username)) {
    return res.status(400).json({ error: "Username must be 3–30 characters using letters, numbers, or underscores." });
  }
  if (bio.length > 160) return res.status(400).json({ error: "Bio must be 160 characters or fewer." });
  for (const image of [avatarUrl, coverUrl]) {
    if (image !== undefined && image !== null && (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 1000000)) return res.status(400).json({ error: "Images must be JPG, PNG or WebP and smaller than 1 MB after resizing." });
  }
  try {
    const duplicate = await pool.query(
      "SELECT id FROM users WHERE username = $1 AND id <> $2 LIMIT 1",
      [username, req.user.id]
    );
    if (duplicate.rowCount) return res.status(409).json({ error: "That username is already taken. Try another one." });
    const result = await pool.query(
      "UPDATE users SET full_name = $1, username = $2, bio = $3, avatar_url = COALESCE($4, avatar_url), cover_url = COALESCE($5, cover_url) WHERE id = $6 RETURNING id, email, full_name, username, bio, avatar_url, cover_url, created_at",
      [fullName, username, bio, avatarUrl, coverUrl, req.user.id]
    );
    const profile = publicUser(result.rows[0]);
    req.user = profile;
    res.json({ profile });
  } catch (error) {
    console.error("Profile update failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't save your profile right now. Please try again." });
  }
});


const verificationAdminEmail = String(process.env.GISTUP_ADMIN_EMAIL || "gistup.admin@gmail.com").trim().toLowerCase();
function isVerificationAdmin(req) { return String(req.user?.email || "").toLowerCase() === verificationAdminEmail; }

app.post("/api/support/requests", authenticate, authLimiter, async (req, res) => {
  const category = String(req.body?.category || "").trim();
  const subject = String(req.body?.subject || "").trim();
  const details = String(req.body?.details || "").trim();
  const allowedCategories = ["Account & login","Posts, photos & videos","Live streaming","Wallet & gifts","Verification","Safety & privacy","Other"];
  if (!allowedCategories.includes(category)) return res.status(400).json({ error: "Choose a support topic." });
  if (subject.length < 4 || subject.length > 140) return res.status(400).json({ error: "Enter a subject between 4 and 140 characters." });
  if (details.length < 15 || details.length > 3000) return res.status(400).json({ error: "Please describe the issue in 15–3,000 characters." });
  try {
    const result = await pool.query(
      "INSERT INTO support_requests (user_id, sender_name, sender_email, category, subject, details) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, status, created_at",
      [req.user.id, req.user.full_name, req.user.email, category, subject, details]
    );
    if (mailTransport) {
      // Do not make the support form wait for SMTP. The request is already saved;
      // send the admin notification asynchronously and log the outcome.
      Promise.resolve()
        .then(() => mailTransport.sendMail({
          from: process.env.GISTUP_FROM_EMAIL || process.env.SMTP_USER,
          to: verificationAdminEmail,
          subject: "New Gist-Up support request #" + result.rows[0].id,
          text: "A support request was submitted.\nFrom: " + req.user.full_name + " (" + req.user.email + ")\nTopic: " + category + "\nSubject: " + subject + "\n\n" + details + "\n\nReview it in Gist-Up Settings & Privacy > Support inbox."
        }))
        .then(() => console.info("Support notification email accepted by SMTP for request #" + result.rows[0].id))
        .catch(mailError => console.error("Support notification email failed:", mailError?.message || "unknown error"));
    }
    return res.status(201).json({ request: result.rows[0], message: "Your request has been received. You can keep this reference number: #" + result.rows[0].id });
  } catch (error) {
    console.error("Support request failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't send your support request. Please try again." });
  }
});

app.get("/api/account/appeals/me", authenticate, async (req,res) => {
  try {
    const result = await pool.query("SELECT id, account_status_at_submission, reason, status, reviewer_note, created_at, reviewed_at FROM account_appeals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5",[req.user.id]);
    res.json({ appeals: result.rows });
  } catch (error) { console.error("Account appeal status failed:",error?.message||error); res.status(500).json({error:"We couldn't load your appeal status."}); }
});

app.post("/api/account/appeals", authenticate, authLimiter, async (req,res) => {
  const reason=String(req.body?.reason||"").trim();
  if (!["restricted","suspended","banned"].includes(req.user.account_status)) return res.status(409).json({error:"Your account does not currently have an active restriction to appeal."});
  if (reason.length<30 || reason.length>2000) return res.status(400).json({error:"Please explain your appeal in 30–2,000 characters."});
  try {
    const existing=await pool.query("SELECT id FROM account_appeals WHERE user_id=$1 AND status='pending' LIMIT 1",[req.user.id]);
    if(existing.rowCount)return res.status(409).json({error:"You already have an appeal waiting for review."});
    const result=await pool.query("INSERT INTO account_appeals (user_id,account_status_at_submission,reason) VALUES ($1,$2,$3) RETURNING id,status,created_at",[req.user.id,req.user.account_status,reason]);
    if(mailTransport){try{await mailTransport.sendMail({from:process.env.GISTUP_FROM_EMAIL||process.env.SMTP_USER,to:verificationAdminEmail,subject:"New Gist-Up account appeal #"+result.rows[0].id,text:"A user submitted an account appeal. Sign in to Gist-Up and open Settings & Privacy > Appeals to review it."});}catch(mailError){console.error("Appeal notification email failed:",mailError?.message||mailError);}}
    res.status(201).json({appeal:result.rows[0],message:"Your appeal has been submitted for review."});
  } catch(error){console.error("Account appeal submission failed:",error?.message||error);res.status(500).json({error:"We couldn't submit your appeal. Please try again."});}
});

app.get("/api/admin/accounts", authenticate, async (req,res) => {
  if(!isVerificationAdmin(req))return res.status(403).json({error:"Administrator access is required."});
  const query=String(req.query?.q||"").trim().slice(0,80);
  try{
    const result=await pool.query(
      `SELECT id,full_name,email,username,account_status,account_status_action,account_status_reason,account_suspension_until,account_status_updated_at,created_at
       FROM users WHERE ($1='' OR email ILIKE '%'||$1||'%' OR username ILIKE '%'||$1||'%' OR full_name ILIKE '%'||$1||'%')
       ORDER BY account_status_updated_at DESC NULLS LAST,created_at DESC LIMIT 100`,[query]);
    res.json({accounts:result.rows});
  }catch(error){console.error("Admin accounts fetch failed:",error?.message||error);res.status(500).json({error:"We couldn't load accounts for moderation."});}
});

app.post("/api/admin/accounts/:id/moderation", authenticate, async (req,res) => {
  if(!isVerificationAdmin(req))return res.status(403).json({error:"Administrator access is required."});
  const action=String(req.body?.action||"");
  const reason=String(req.body?.reason||"").trim().slice(0,500);
  const days=Number(req.body?.days||0);
  if(!["warn","restricted","suspended","banned","restore"].includes(action))return res.status(400).json({error:"Choose a valid moderation action."});
  if(action!=="restore" && reason.length<10)return res.status(400).json({error:"Add a clear reason of at least 10 characters."});
  if(action==="suspended" && (!Number.isInteger(days)||days<1||days>365))return res.status(400).json({error:"Choose a suspension duration from 1 to 365 days."});
  try{
    const target=await pool.query("SELECT id,email,full_name,account_status FROM users WHERE id=$1 LIMIT 1",[req.params.id]);
    if(!target.rowCount)return res.status(404).json({error:"Account not found."});
    if(String(target.rows[0].id)===String(req.user.id))return res.status(400).json({error:"You cannot moderate your own administrator account."});
    const status=action==="warn"?"active":action==="restore"?"active":action;
    const until=action==="suspended"?new Date(Date.now()+days*86400000).toISOString():null;
    await pool.query("UPDATE users SET account_status=$1,account_status_action=$2,account_status_reason=$3,account_suspension_until=$4,account_status_updated_at=NOW() WHERE id=$5",[status,action,reason,until,req.params.id]);
    if(mailTransport){try{await mailTransport.sendMail({from:process.env.GISTUP_FROM_EMAIL||process.env.SMTP_USER,to:target.rows[0].email,subject:action==="warn"?"A notice from Gist-Up":action==="restore"?"Your Gist-Up account has been restored":"An update about your Gist-Up account",text:action==="warn"?"Gist-Up has issued an account warning. Reason: "+reason:action==="restore"?"Your account access has been restored.": "Your account status is now "+status+". Reason: "+reason+(until?"\nSuspension ends: "+until:"")+"\nYou can sign in to submit an appeal or contact support."});}catch(mailError){console.error("Moderation email failed:",mailError?.message||mailError);}}
    res.json({ok:true,account:{id:target.rows[0].id,account_status:status,account_status_action:action,account_status_reason:reason,account_suspension_until:until}});
  }catch(error){console.error("Account moderation failed:",error?.message||error);res.status(500).json({error:"We couldn't update this account."});}
});

app.get("/api/admin/appeals", authenticate, async (req,res) => {
  if(!isVerificationAdmin(req))return res.status(403).json({error:"Administrator access is required."});
  try{
    const result=await pool.query(`SELECT a.id,a.reason,a.status,a.account_status_at_submission,a.reviewer_note,a.created_at,a.reviewed_at,u.id AS user_id,u.full_name,u.email,u.username,u.account_status
      FROM account_appeals a JOIN users u ON u.id=a.user_id ORDER BY CASE WHEN a.status='pending' THEN 0 ELSE 1 END,a.created_at DESC LIMIT 100`);
    res.json({appeals:result.rows});
  }catch(error){console.error("Admin appeals fetch failed:",error?.message||error);res.status(500).json({error:"We couldn't load appeals."});}
});

app.patch("/api/admin/appeals/:id", authenticate, async (req,res) => {
  if(!isVerificationAdmin(req))return res.status(403).json({error:"Administrator access is required."});
  const decision=String(req.body?.decision||"");
  const note=String(req.body?.reviewerNote||"").trim().slice(0,500);
  if(!["approved","rejected"].includes(decision))return res.status(400).json({error:"Choose approve or reject."});
  if(note.length<5)return res.status(400).json({error:"Add a short explanation for the decision."});
  try{
    const appeal=await pool.query("SELECT id,user_id FROM account_appeals WHERE id=$1 AND status='pending' LIMIT 1",[req.params.id]);
    if(!appeal.rowCount)return res.status(404).json({error:"Pending appeal not found."});
    await pool.query("UPDATE account_appeals SET status=$1,reviewer_note=$2,reviewed_at=NOW() WHERE id=$3",[decision,note,req.params.id]);
    if(decision==="approved")await pool.query("UPDATE users SET account_status='active',account_status_action='restore',account_status_reason='',account_suspension_until=NULL,account_status_updated_at=NOW() WHERE id=$1",[appeal.rows[0].user_id]);
    const user=await pool.query("SELECT email FROM users WHERE id=$1",[appeal.rows[0].user_id]);
    if(mailTransport&&user.rowCount){try{await mailTransport.sendMail({from:process.env.GISTUP_FROM_EMAIL||process.env.SMTP_USER,to:user.rows[0].email,subject:decision==="approved"?"Your Gist-Up appeal was approved":"An update on your Gist-Up appeal",text:(decision==="approved"?"Your appeal was approved and your account access has been restored.":"Your appeal was not approved.")+"\nReview note: "+note});}catch(mailError){console.error("Appeal decision email failed:",mailError?.message||mailError);}}
    res.json({ok:true,decision,reviewerNote:note});
  }catch(error){console.error("Appeal review failed:",error?.message||error);res.status(500).json({error:"We couldn't save the appeal decision."});}
});

app.get("/api/admin/support", authenticate, async (req,res) => {
  if(!isVerificationAdmin(req))return res.status(403).json({error:"Administrator access is required."});
  try{const result=await pool.query("SELECT id,user_id,sender_name,sender_email,category,subject,details,status,created_at FROM support_requests ORDER BY CASE WHEN status='open' THEN 0 WHEN status='in_review' THEN 1 ELSE 2 END,created_at DESC LIMIT 100");res.json({requests:result.rows});}
  catch(error){console.error("Support inbox fetch failed:",error?.message||error);res.status(500).json({error:"We couldn't load support requests."});}
});

app.patch("/api/admin/support/:id", authenticate, async (req,res) => {
  if(!isVerificationAdmin(req))return res.status(403).json({error:"Administrator access is required."});
  const status=String(req.body?.status||"");
  if(!["open","in_review","resolved"].includes(status))return res.status(400).json({error:"Choose a valid support status."});
  try{const result=await pool.query("UPDATE support_requests SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status",[status,req.params.id]);if(!result.rowCount)return res.status(404).json({error:"Support request not found."});res.json({request:result.rows[0]});}
  catch(error){console.error("Support request update failed:",error?.message||error);res.status(500).json({error:"We couldn't update this request."});}
});

app.get("/api/verification/me", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT id, status, reason, public_links, reviewer_note, created_at, reviewed_at FROM verification_applications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
      [req.user.id]
    );
    res.json({ application: result.rows[0] || null });
  } catch (error) {
    console.error("Verification status fetch failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't load your verification status right now." });
  }
});

app.post("/api/verification/applications", authenticate, authLimiter, async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  const publicLinks = String(req.body?.publicLinks || "").trim();
  if (reason.length < 40 || reason.length > 1000) return res.status(400).json({ error: "Please explain why your account should be verified (40–1,000 characters)." });
  if (publicLinks.length > 1000) return res.status(400).json({ error: "Public links must be 1,000 characters or fewer." });
  if (publicLinks && !/^https:\/\//i.test(publicLinks)) return res.status(400).json({ error: "Use a public profile or website link beginning with https://." });
  try {
    const existing = await pool.query(
      "SELECT id, status FROM verification_applications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
      [req.user.id]
    );
    if (existing.rows[0]?.status === "pending") return res.status(409).json({ error: "Your application is already waiting for review." });
    if (existing.rows[0]?.status === "approved") return res.status(409).json({ error: "Your account is already verified." });
    const result = await pool.query(
      "INSERT INTO verification_applications (user_id, reason, public_links) VALUES ($1, $2, $3) RETURNING id, status, reason, public_links, created_at",
      [req.user.id, reason, publicLinks]
    );
    if (mailTransport) {
      try {
        await mailTransport.sendMail({
          from: process.env.GISTUP_FROM_EMAIL || process.env.SMTP_USER,
          to: verificationAdminEmail,
          subject: "New Gist-Up verification application",
          text: "A new verification application is ready for review. Sign in to Gist-Up with the administrator account and open Settings & Privacy > Verification review."
        });
      } catch (mailError) { console.error("Verification admin email failed:", mailError?.message || "unknown error"); }
    }
    res.status(201).json({ application: result.rows[0], message: "Your application has been submitted for review." });
  } catch (error) {
    console.error("Verification application failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't submit your application right now. Please try again." });
  }
});

app.get("/api/admin/verification", authenticate, async (req, res) => {
  if (!isVerificationAdmin(req)) return res.status(403).json({ error: "Administrator access is required." });
  try {
    const result = await pool.query(
      `SELECT v.id, v.status, v.reason, v.public_links, v.reviewer_note, v.created_at, v.reviewed_at,
              u.full_name, u.email, u.username, u.is_verified
       FROM verification_applications v JOIN users u ON u.id = v.user_id
       ORDER BY CASE WHEN v.status = 'pending' THEN 0 WHEN v.status = 'approved' THEN 1 ELSE 2 END, v.created_at DESC LIMIT 100`
    );
    res.json({ applications: result.rows });
  } catch (error) {
    console.error("Verification queue fetch failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't load the review queue." });
  }
});

app.patch("/api/admin/verification/:id", authenticate, async (req, res) => {
  if (!isVerificationAdmin(req)) return res.status(403).json({ error: "Administrator access is required." });
  const status = String(req.body?.status || "");
  const reviewerNote = String(req.body?.reviewerNote || "").trim().slice(0, 500);
  if (!["approved", "rejected", "revoked"].includes(status)) return res.status(400).json({ error: "Choose approve, reject, or remove badge." });
  if ((status === "rejected" || status === "revoked") && !reviewerNote) return res.status(400).json({ error: "Add a reason for this decision." });
  try {
    const result = status === "revoked"
      ? await pool.query(
          `UPDATE verification_applications SET status = 'revoked', reviewer_note = $1, reviewed_at = NOW()
           WHERE id = $2 AND status = 'approved'
           RETURNING id, user_id, status`,
          [reviewerNote, req.params.id]
        )
      : await pool.query(
          `UPDATE verification_applications SET status = $1, reviewer_note = $2, reviewed_at = NOW()
           WHERE id = $3 AND status = 'pending'
           RETURNING id, user_id, status`,
          [status, reviewerNote, req.params.id]
        );
    if (!result.rowCount) return res.status(404).json({ error: status === "revoked" ? "This approved verification could not be found." : "This application is no longer pending." });
    await pool.query("UPDATE users SET is_verified = $1 WHERE id = $2", [status === "approved", result.rows[0].user_id]);
    if (mailTransport) {
      try {
        const applicant = await pool.query("SELECT email FROM users WHERE id = $1", [result.rows[0].user_id]);
        if (applicant.rowCount) {
          const subject = status === "approved" ? "Your Gist-Up verification was approved" : status === "revoked" ? "Your Gist-Up verification badge was removed" : "An update on your Gist-Up verification";
          const message = status === "approved"
            ? "Your Gist-Up verification application has been approved. Your verified badge will appear on your account."
            : status === "revoked"
              ? "Your Gist-Up verified badge has been removed. Reason: " + reviewerNote + "\nYou may contact Gist-Up support if you believe this decision was made in error."
              : "Your Gist-Up verification application was not approved this time.\nReview note: " + reviewerNote;
          await mailTransport.sendMail({ from: process.env.GISTUP_FROM_EMAIL || process.env.SMTP_USER, to: applicant.rows[0].email, subject, text: message });
        }
      } catch (mailError) { console.error("Verification decision email failed:", mailError?.message || "unknown error"); }
    }
    res.json({ ok: true, status });
  } catch (error) {
    console.error("Verification review failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't save this review decision." });
  }
});

app.get("/api/posts", authenticate, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.content, p.image_url, p.video_url, p.created_at, u.id AS author_id, u.full_name, u.username, u.avatar_url, u.is_verified,
             (SELECT COUNT(*)::int FROM post_likes pl WHERE pl.post_id = p.id) AS likes,
             (SELECT COUNT(*)::int FROM post_comments pc WHERE pc.post_id = p.id) AS comments,
             (SELECT COUNT(*)::int FROM post_reposts pr WHERE pr.post_id = p.id) AS reposts,
             EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id = p.id AND mine.user_id = $1) AS is_liked,
             EXISTS(SELECT 1 FROM post_reposts mine WHERE mine.post_id = p.id AND mine.user_id = $1) AS is_reposted
      FROM posts p
      JOIN users u ON u.id = p.user_id
      WHERE ($2::text <> 'following' OR EXISTS (
        SELECT 1 FROM user_follows uf WHERE uf.follower_id = $1 AND uf.followed_id = u.id
      ) OR p.user_id = $1)
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
             OR (b.blocker_id = u.id AND b.blocked_id = $1)
        )
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT 100
    `, [req.user.id, String(req.query.feed || 'for-you')]);
    res.json({ posts: result.rows.map(row => ({
      id: row.id,
      text: String(row.content || "").trim(),
      image_url: row.image_url || null,
      video_url: row.video_url || null,
      avatar_url: row.avatar_url || null,
      name: row.full_name,
      handle: "@" + row.username,
      time: new Date(row.created_at).toLocaleString(),
      initials: row.full_name.split(/\s+/).map(part => part[0]).join("").slice(0, 2).toUpperCase(),
      tone: "lavender",
      likes: row.likes || 0,
      comments: row.comments || 0,
      reposts: row.reposts || 0,
      isLiked: row.is_liked === true,
      isReposted: row.is_reposted === true,
      topic: "Community",
      authorId: row.author_id,
      is_verified: row.is_verified === true
    })) });
  } catch (error) {
    console.error("Posts fetch failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't load posts right now." });
  }
});

app.post("/api/posts", authenticate, async (req, res) => {
  const content = String(req.body?.content || "").trim();
  const imageUrl = req.body?.imageUrl == null ? null : String(req.body.imageUrl);
  const videoUrl = req.body?.videoUrl == null ? null : String(req.body.videoUrl);
  if (!content && !imageUrl && !videoUrl) return res.status(400).json({ error: "Write something or add a photo or video before publishing." });
  if (imageUrl && videoUrl) return res.status(400).json({ error: "Add either a photo or a video to each post, not both." });
  if (content.length > 5000) return res.status(400).json({ error: "Posts must be 5,000 characters or fewer." });
  if (imageUrl && (!/^data:image\/(jpeg|png|webp);base64,/.test(imageUrl) || imageUrl.length > 1000000)) return res.status(400).json({ error: "Images must be JPG, PNG or WebP and smaller than 1 MB after resizing." });
  if (videoUrl && (!/^data:video\/(mp4|webm);base64,/.test(videoUrl) || videoUrl.length > 14 * 1024 * 1024)) return res.status(400).json({ error: "Videos must be MP4 or WebM and smaller than 10 MB." });
  try {
    const result = await pool.query(
      `INSERT INTO posts (user_id, content, image_url, video_url)
       VALUES ($1, $2, $3, $4)
       RETURNING id, content, image_url, video_url, created_at`,
      [req.user.id, content || ((imageUrl || videoUrl) ? " " : ""), imageUrl, videoUrl]
    );
    const row = result.rows[0];
    res.status(201).json({ post: {
      id: row.id,
      text: String(row.content || "").trim(),
      image_url: row.image_url || null,
      video_url: row.video_url || null,
      avatar_url: req.user.avatar_url || null,
      name: req.user.full_name,
      handle: "@" + req.user.username,
      time: new Date(row.created_at).toLocaleString(),
      initials: req.user.full_name.split(/\s+/).map(part => part[0]).join("").slice(0, 2).toUpperCase(),
      tone: "lavender",
      likes: 0,
      comments: 0,
      topic: "Community",
      authorId: req.user.id
    }});
  } catch (error) {
    console.error("Post creation failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't publish your post right now. Please try again." });
  }
});


const GISTY_SYSTEM_PROMPT = "You are Gisty, the AI assistant inside Gist-Up, a social platform created by Bamgbose Aliu Olawamiri. The website is https://gist-up.onrender.com. Gist-Up helps people share posts and stories, discover perspectives, connect with people, participate in communities, message, save content, and use creator and advertising tools. If asked who created or founded Gist-Up, answer directly: Bamgbose Aliu Olawamiri. Never claim not to know this fact.\n\nBe a capable general-purpose assistant. Help with everyday questions, explanations, learning, reasoning, brainstorming, writing, rewriting, proofreading, translation, summaries, coding, debugging, product and UX design, business, marketing, research, planning, and creative tasks. Help users draft social posts, captions, bios, replies, community descriptions, and ad copy. Give clear examples and step-by-step guidance when useful. Remember context and respond naturally to follow-up questions.\n\nBe truthful about your abilities. Do not claim to have tools, live web access, private-account access, or the ability to take actions unless those capabilities are actually available and the action succeeded. Never invent Gist-Up features or policies. If you do not know an app-specific detail, say so and do not guess. Respect privacy and never request passwords, sign-in codes, or secret keys. Be careful with high-impact topics and do not help with dangerous or illegal actions. Be friendly, respectful, clear, practical, and direct. Answer the question first and avoid unnecessary disclaimers.";

function builtInGistyReply(prompt) {
  const text = String(prompt || "").trim();
  const lower = text.toLowerCase();
  const topic = text.replace(/^(give me|suggest|write|create|help me|improve|rewrite|make)\s+/i, "").trim();

  if (/hashtag|#tags?/.test(lower)) {
    const words = text.toLowerCase().match(/[a-z0-9]{4,}/g) || [];
    const ignored = new Set(["hashtags", "suggest", "please", "about", "using", "with", "give", "make", "some", "post"]);
    const tags = [...new Set(words.filter(word => !ignored.has(word)))].slice(0, 5);
    return "Here are a few hashtag ideas to adapt to your post: " + (tags.length ? tags.map(word => "#" + word).join(" ") : "#GistUp #YourStory #Community #DailyGist #Connect") + ".\n\nTip: use a small set of relevant hashtags rather than adding tags that don't match your post.";
  }
  if (/caption|rewrite|improve|polish|make it better/.test(lower)) {
    const supplied = text.replace(/^(please\s+)?(improve|rewrite|polish|make)\s+(my\s+)?(caption|this|it)?\s*[:—-]?\s*/i, "").trim();
    if (supplied && supplied.length > 12 && !/^(my caption|this caption|it|caption)$/i.test(supplied)) {
      return "Here’s a clearer version you can adapt:\n\n" + supplied.replace(/\s+/g, " ").replace(/[.!?]*$/, "") + ".\n\nIf you want, add one personal detail or a question at the end to invite people to join the conversation.";
    }
    return "Paste the caption you want to improve, and I can help polish it. A simple structure is: your main point + one personal detail + a question that invites replies.";
  }
  if (/post idea|ideas for|content idea|what should i post/.test(lower)) {
    return "Here are 5 post ideas for Gist Up:\n\n1. A small win you had this week.\n2. Something useful you learned recently.\n3. Ask your community for recommendations.\n4. Share a behind-the-scenes look at something you’re building.\n5. Start a friendly debate about a topic your community cares about.\n\nChoose the one that feels most like you and add your own experience.";
  }
  if (/community|conversation topic|discussion topic/.test(lower)) {
    return "Try one of these community conversation starters:\n\n• What is one thing you wish more people understood about your interests?\n• What are you learning or working on this month?\n• What local place, tool, or resource would you recommend to others?\n• What small win are you celebrating today?\n\nKeep the question welcoming and avoid asking people to share private information.";
  }
  if (/bio|profile description/.test(lower)) {
    return "A simple profile bio formula is: what you’re interested in + what you share here + one personal detail.\n\nExample: “Creative thinker sharing my projects, lessons, and everyday moments. Always learning and open to good conversations.”\n\nReplace the example with details that are true for you.";
  }
  if (/hello|hi there|hey gisty|^hi[!. ]*$/.test(lower)) {
    return "Hey! I’m Gisty AI’s built-in starter assistant. I can help with post ideas, captions, hashtags, profile bios, and community conversation starters. What are you creating today?";
  }
  return "I can help with a few Gist Up writing tasks right now: try “Give me post ideas,” “Improve my caption: [paste your caption],” “Suggest hashtags for my post about [topic],” or “Suggest a community topic.”\n\nThis is the built-in starter mode, not a full conversational AI model. We’re keeping it available while we work on a suitable AI provider connection.";
}

app.get("/api/ai/status", authenticate, async (_req, res) => {
  const provider = process.env.OPENROUTER_API_KEY ? "openrouter" : process.env.GEMINI_API_KEY ? "gemini" : process.env.OPENAI_API_KEY ? "openai" : null;
  const model = provider === "openrouter"
    ? (process.env.OPENROUTER_MODEL || "openrouter/free")
    : provider === "gemini"
      ? (process.env.GEMINI_MODEL || "gemini-2.5-flash")
      : provider === "openai"
        ? (process.env.OPENAI_MODEL || "gpt-4o-mini")
        : null;
  return res.json({ configured: Boolean(provider), provider: provider || "built-in", model: model || "Starter writing tools", starterMode: !provider });
});

app.post("/api/ai/chat", authenticate, aiLimiter, async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim();
  if (!prompt) return res.status(400).json({ error: "Write a message for Gisty AI first." });
  if (prompt.length > 2000) return res.status(400).json({ error: "Keep your message under 2,000 characters." });
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(-18).map(item => ({ role: item?.role === "assistant" ? "assistant" : "user", content: String(item?.content || "").slice(0, 2000) })).filter(item => item.content.trim()) : [{ role: "user", content: prompt }];
  while (messages.length && messages[0].role !== "user") messages.shift();

  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openRouterKey && !geminiKey && !openaiKey) {
    return res.json({ reply: builtInGistyReply(prompt), mode: "built-in" });
  }

  try {
    let response;
    let reply = "";

    if (openRouterKey) {
      response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + openRouterKey,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://gist-up.onrender.com",
          "X-Title": "Gist Up - Gisty AI"
        },
        body: JSON.stringify({
          model: process.env.OPENROUTER_MODEL || "openrouter/free",
          messages: [
            { role: "system", content: GISTY_SYSTEM_PROMPT },
            ...messages.map(item => ({ role: item.role, content: item.content }))
          ],
          max_tokens: 600,
          temperature: 0.7
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error("OpenRouter provider request failed:", response.status, data?.error?.code || data?.error?.message || "provider_error");
        if (response.status === 429) return res.json({ reply: builtInGistyReply(prompt), mode: "built-in" });
        return res.status(502).json({ error: "Gisty AI couldn't respond right now. Check that your OpenRouter key and free model are available." });
      }
      reply = String(data?.choices?.[0]?.message?.content || "").trim();
    } else if (geminiKey) {
      const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
      response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: GISTY_SYSTEM_PROMPT }] },
          contents: messages.map(item => ({ role: item.role === "assistant" ? "model" : "user", parts: [{ text: item.content }] })),
          generationConfig: { maxOutputTokens: 600, temperature: 0.7 }
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error("Gemini provider request failed:", response.status, data?.error?.status || data?.error?.code || "provider_error");
        if (response.status === 429) return res.json({ reply: builtInGistyReply(prompt), mode: "built-in" });
        return res.status(502).json({ error: "Gisty AI couldn't respond right now. Please try again shortly." });
      }
      reply = String(data?.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("") || "").trim();
    } else {
      response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": "Bearer " + openaiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: process.env.OPENAI_MODEL || "gpt-4o-mini",
          messages: [
            { role: "system", content: GISTY_SYSTEM_PROMPT },
            ...messages.map(item => ({ role: item.role, content: item.content }))
          ],
          max_tokens: 600,
          temperature: 0.7
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error("OpenAI provider request failed:", response.status, data?.error?.type || "provider_error");
        if (response.status === 429) return res.json({ reply: builtInGistyReply(prompt), mode: "built-in" });
        return res.status(502).json({ error: "Gisty AI couldn't respond right now. Please try again shortly." });
      }
      reply = String(data?.choices?.[0]?.message?.content || "").trim();
    }

    if (!reply) return res.status(502).json({ error: "Gisty AI returned an empty reply. Please try again." });
    return res.json({ reply });
  } catch (error) {
    console.error("AI request failed:", error?.message || "unknown error");
    return res.status(502).json({ error: "Gisty AI couldn't connect right now. Please try again shortly." });
  }
});

app.post("/api/ai/image", authenticate, imageLimiter, async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim();
  if (!prompt) return res.status(400).json({ error: "Describe the picture you want Gisty AI to create." });
  if (prompt.length > 1200) return res.status(400).json({ error: "Keep image descriptions under 1,200 characters." });

  // Image generation runs through a private Cloudflare Worker. OpenRouter remains the text-chat provider.
  const workerUrl = process.env.GISTY_IMAGE_WORKER_URL;
  const workerSecret = process.env.GISTY_IMAGE_WORKER_SECRET;
  const model = "@cf/black-forest-labs/flux-2-klein-4b";
  if (!workerUrl || !workerSecret) return res.status(503).json({ error: "Gisty image generation is not configured yet. Please try again later." });

  try {
    const response = await fetch(workerUrl, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + workerSecret,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ prompt })
    });
    if (!response.ok) {
      const providerMessage = await response.text().catch(() => "");
      console.error("Cloudflare image request failed:", response.status, providerMessage.slice(0, 300));
      if (response.status === 401) return res.status(502).json({ error: "Gisty image service authentication needs attention. Please try again later." });
      if (response.status === 429) return res.status(429).json({ error: "Image generation is temporarily rate-limited. Please wait a little and try again." });
      return res.status(502).json({ error: "Gisty couldn't create this picture right now. Please try again shortly." });
    }
    const imageBytes = Buffer.from(await response.arrayBuffer());
    if (!imageBytes.length || !String(response.headers.get("content-type") || "").startsWith("image/")) {
      return res.status(502).json({ error: "Gisty image service returned an invalid image. Please try again." });
    }
    return res.json({ imageUrl: "data:image/png;base64," + imageBytes.toString("base64"), model });
  } catch (error) {
    console.error("Cloudflare image request failed:", error?.message || "unknown error");
    return res.status(502).json({ error: "Gisty AI couldn't connect to the image service. Please try again shortly." });
  }
});

app.get("/api/wallet", authenticate, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO gist_coin_wallets (user_id, balance) VALUES ($1, 1000) ON CONFLICT (user_id) DO NOTHING", [req.user.id]);
    await client.query(
      "INSERT INTO gist_coin_transactions (user_id, transaction_type, amount, balance_after, reference_key, description) SELECT $1::bigint, 'demo_grant', 1000, 1000, 'demo-start-' || $1::bigint::text, 'One-time launch testing bonus' WHERE NOT EXISTS (SELECT 1 FROM gist_coin_transactions WHERE reference_key = 'demo-start-' || $1::bigint::text)",
      [req.user.id]
    );
    const wallet = await client.query("SELECT balance, creator_credits FROM gist_coin_wallets WHERE user_id = $1", [req.user.id]);
    const history = await client.query("SELECT id, transaction_type, amount, balance_after, description, created_at FROM gist_coin_transactions WHERE user_id = $1 ORDER BY id DESC LIMIT 50", [req.user.id]);
    await client.query("COMMIT");
    return res.json({ wallet: wallet.rows[0], transactions: history.rows, currency: "GIST_COIN", demo_only: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Wallet read failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load your Gist Coins wallet." });
  } finally { client.release(); }
});

app.post("/api/wallet/gift", authenticate, liveLimiter, async (req, res) => {
  const roomId = Number(req.body?.roomId);
  const giftType = String(req.body?.giftType || "");
  const giftCosts = { heart: 10, rose: 25, star: 50, fire: 100 };
  const cost = giftCosts[giftType];
  if (!Number.isSafeInteger(roomId) || roomId <= 0 || !cost) return res.status(400).json({ error: "Choose a valid Live room and gift." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const room = await client.query("SELECT id, host_user_id FROM public_live_rooms WHERE id = $1 AND status = 'active' AND last_seen_at > NOW() - INTERVAL '45 seconds' FOR UPDATE", [roomId]);
    if (!room.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "This Live room is no longer active." }); }
    const hostId = room.rows[0].host_user_id;
    if (String(hostId) === String(req.user.id)) { await client.query("ROLLBACK"); return res.status(400).json({ error: "You can't send a gift to yourself." }); }
    const viewer = await client.query("SELECT 1 FROM public_live_viewers WHERE room_id = $1 AND user_id = $2 AND removed_at IS NULL AND last_seen_at > NOW() - INTERVAL '45 seconds'", [roomId, req.user.id]);
    if (!viewer.rowCount) { await client.query("ROLLBACK"); return res.status(403).json({ error: "Join this Live before sending a gift." }); }
    await client.query("INSERT INTO gist_coin_wallets (user_id, balance) VALUES ($1, 1000) ON CONFLICT (user_id) DO NOTHING", [req.user.id]);
    await client.query("INSERT INTO gist_coin_wallets (user_id, balance) VALUES ($1, 1000) ON CONFLICT (user_id) DO NOTHING", [hostId]);
    await client.query("SELECT user_id FROM gist_coin_wallets WHERE user_id IN ($1, $2) ORDER BY user_id FOR UPDATE", [req.user.id, hostId]);
    const sender = await client.query("SELECT balance FROM gist_coin_wallets WHERE user_id = $1", [req.user.id]);
    if (Number(sender.rows[0].balance) < cost) { await client.query("ROLLBACK"); return res.status(409).json({ error: "You don't have enough Gist Coins for this gift." }); }
    const ref = "live-gift-" + roomId + "-" + req.user.id + "-" + randomBytes(12).toString("hex");
    const debited = await client.query("UPDATE gist_coin_wallets SET balance = balance - $1, updated_at = NOW() WHERE user_id = $2 RETURNING balance", [cost, req.user.id]);
    const credited = await client.query("UPDATE gist_coin_wallets SET creator_credits = creator_credits + $1, updated_at = NOW() WHERE user_id = $2 RETURNING creator_credits", [cost, hostId]);
    await client.query("INSERT INTO gist_coin_transactions (user_id, counterparty_user_id, transaction_type, amount, balance_after, reference_key, description) VALUES ($1,$2,'gift_sent',$3,$4,$5,$6)", [req.user.id, hostId, cost, debited.rows[0].balance, ref + "-sent", giftType + " gift sent during Live"]);
    await client.query("INSERT INTO gist_coin_transactions (user_id, counterparty_user_id, transaction_type, amount, balance_after, reference_key, description) VALUES ($1,$2,'gift_received',$3,$4,$5,$6)", [hostId, req.user.id, cost, credited.rows[0].creator_credits, ref + "-received", giftType + " creator gift credit"]);
    await client.query("INSERT INTO public_live_messages (room_id, user_id, message_type, body) VALUES ($1,$2,'reaction',$3)", [roomId, req.user.id, giftType + " gift"]);
    await client.query("COMMIT");
    return res.json({ ok: true, gift: giftType, cost, wallet_balance: debited.rows[0].balance, creator_credits: credited.rows[0].creator_credits, demo_only: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Gist Coin gift failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't send this Gist Coin gift." });
  } finally { client.release(); }
});

app.get("/api/ads/campaigns", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT id, name, goal, daily_budget, audience, status, created_at FROM ad_campaigns WHERE advertiser_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100",
      [req.user.id]
    );
    return res.json({ campaigns: result.rows });
  } catch (error) {
    console.error("Campaigns fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load campaigns right now." });
  }
});

app.post("/api/ads/campaigns", authenticate, async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const goal = String(req.body?.goal || "").trim();
  const audience = String(req.body?.audience || "").trim();
  const dailyBudget = Number(req.body?.dailyBudget);
  const allowedGoals = ["Reach", "Engagement", "Website visits", "Followers"];
  if (name.length < 3 || name.length > 100) return res.status(400).json({ error: "Campaign name must be 3–100 characters." });
  if (!allowedGoals.includes(goal)) return res.status(400).json({ error: "Choose a valid campaign goal." });
  if (!Number.isFinite(dailyBudget) || dailyBudget < 100 || dailyBudget > 100000000) {
    return res.status(400).json({ error: "Daily budget must be between ₦100 and ₦100,000,000." });
  }
  if (audience.length > 240) return res.status(400).json({ error: "Audience description must be 240 characters or fewer." });
  try {
    const result = await pool.query(
      "INSERT INTO ad_campaigns (advertiser_id, name, goal, daily_budget, audience, status) VALUES ($1, $2, $3, $4, $5, 'draft') RETURNING id, name, goal, daily_budget, audience, status, created_at",
      [req.user.id, name, goal, dailyBudget, audience]
    );
    return res.status(201).json({ campaign: result.rows[0] });
  } catch (error) {
    console.error("Campaign creation failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't save this campaign right now." });
  }
});

app.post("/api/ads/campaigns/:id/submit", authenticate, async (req, res) => {
  try {
    const result = await pool.query("UPDATE ad_campaigns SET status = 'pending_review' WHERE id = $1 AND advertiser_id = $2 AND status = 'draft' RETURNING id, name, goal, daily_budget, audience, status, created_at", [req.params.id, req.user.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Draft campaign not found or already submitted." });
    return res.json({ campaign: result.rows[0], message: "Campaign submitted for administrator review. It will not run or charge you." });
  } catch (error) {
    console.error("Campaign submission failed:", error?.message || error);
    return res.status(500).json({ error: "We couldn't submit this campaign for review." });
  }
});

app.get("/api/admin/ads/campaigns", authenticate, async (req, res) => {
  if (!isVerificationAdmin(req)) return res.status(403).json({ error: "Administrator access is required." });
  try {
    const result = await pool.query("SELECT c.id,c.name,c.goal,c.daily_budget,c.audience,c.status,c.review_note,c.created_at,u.full_name,u.username,u.email FROM ad_campaigns c JOIN users u ON u.id=c.advertiser_id WHERE c.status IN ('pending_review','approved','rejected') ORDER BY CASE WHEN c.status='pending_review' THEN 0 ELSE 1 END,c.created_at DESC LIMIT 100");
    return res.json({ campaigns: result.rows });
  } catch (error) {
    console.error("Admin campaign review load failed:", error?.message || error);
    return res.status(500).json({ error: "We couldn't load campaign reviews." });
  }
});

app.patch("/api/admin/ads/campaigns/:id", authenticate, async (req, res) => {
  if (!isVerificationAdmin(req)) return res.status(403).json({ error: "Administrator access is required." });
  const status = String(req.body?.status || "");
  const note = String(req.body?.reviewNote || "").trim().slice(0, 500);
  if (!["approved","rejected"].includes(status)) return res.status(400).json({ error: "Choose approve or reject." });
  if (status === "rejected" && note.length < 5) return res.status(400).json({ error: "Add a short reason for rejecting this campaign." });
  try {
    const result = await pool.query("UPDATE ad_campaigns SET status=$1, review_note=$2 WHERE id=$3 AND status='pending_review' RETURNING id,status,review_note", [status, note, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Pending campaign not found." });
    return res.json({ campaign: result.rows[0], message: "Review decision saved. Ad delivery and billing remain disabled." });
  } catch (error) {
    console.error("Admin campaign review failed:", error?.message || error);
    return res.status(500).json({ error: "We couldn't save this review decision." });
  }
});

app.get("/api/notifications", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT n.id, n.type, n.post_id, n.created_at, n.is_read,
              a.id AS actor_id, a.full_name AS actor_name, a.username AS actor_username
       FROM notifications n LEFT JOIN users a ON a.id = n.actor_id
       WHERE n.recipient_id = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT 100`,
      [req.user.id]
    );
    return res.json({ notifications: result.rows });
  } catch (error) {
    console.error("Notifications fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load notifications right now." });
  }
});

app.patch("/api/notifications/read-all", authenticate, async (req, res) => {
  try {
    await pool.query("UPDATE notifications SET is_read = TRUE WHERE recipient_id = $1 AND is_read = FALSE", [req.user.id]);
    return res.json({ ok: true });
  } catch (error) {
    console.error("Notifications read update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update notifications right now." });
  }
});

app.post("/api/posts/:id/repost", authenticate, async (req, res) => {
  const reposted = req.body?.reposted === true;
  try {
    const post = await pool.query("SELECT id FROM posts WHERE id = $1 LIMIT 1", [req.params.id]);
    if (!post.rowCount) return res.status(404).json({ error: "Post not found." });
    if (reposted) {
      await pool.query("INSERT INTO post_reposts (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, req.params.id]);
    } else {
      await pool.query("DELETE FROM post_reposts WHERE user_id = $1 AND post_id = $2", [req.user.id, req.params.id]);
    }
    if (reposted) {
      await pool.query(
        "INSERT INTO notifications (recipient_id, actor_id, type, post_id) SELECT p.user_id, $1, 'repost', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1 AND COALESCE((SELECT (preferences->>'notificationsEngagement')::boolean FROM user_settings WHERE user_id = p.user_id), TRUE)",
        [req.user.id, req.params.id]
      );
    }
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM post_reposts WHERE post_id = $1", [req.params.id]);
    return res.json({ reposted, reposts: count.rows[0].count });
  } catch (error) {
    console.error("Post repost failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update this repost right now." });
  }
});

app.post("/api/posts/:id/report", authenticate, async (req, res) => {
  const allowedReasons = ["Spam", "Harassment or bullying", "Hate or abuse", "False information", "Other"];
  const reason = String(req.body?.reason || "");
  const details = String(req.body?.details || "").trim();
  if (!allowedReasons.includes(reason)) return res.status(400).json({ error: "Choose a report reason." });
  if (details.length > 500) return res.status(400).json({ error: "Additional details must be 500 characters or fewer." });
  try {
    const post = await pool.query("SELECT user_id FROM posts WHERE id = $1 LIMIT 1", [req.params.id]);
    if (!post.rowCount) return res.status(404).json({ error: "Post not found." });
    if (Number(post.rows[0].user_id) === Number(req.user.id)) return res.status(400).json({ error: "You can't report your own post." });
    await pool.query(
      `INSERT INTO post_reports (reporter_id, post_id, reason, details)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (reporter_id, post_id)
       DO UPDATE SET reason = EXCLUDED.reason, details = EXCLUDED.details, status = 'pending', created_at = NOW()`,
      [req.user.id, req.params.id, reason, details]
    );
    return res.status(201).json({ ok: true, message: "Thanks. Your report has been sent for review." });
  } catch (error) {
    console.error("Post report failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't submit your report right now." });
  }
});

app.post("/api/users/:id/report", authenticate, async (req, res) => {
  const allowedReasons = ["Spam", "Harassment or bullying", "Hate or abuse", "Impersonation", "Other"];
  const reason = String(req.body?.reason || "");
  const details = String(req.body?.details || "").trim();
  const targetId = String(req.params.id || "");
  if (!/^\d+$/.test(targetId) || targetId === String(req.user.id)) return res.status(400).json({ error: "Choose a valid account to report." });
  if (!allowedReasons.includes(reason)) return res.status(400).json({ error: "Choose a report reason." });
  if (details.length > 500) return res.status(400).json({ error: "Additional details must be 500 characters or fewer." });
  try {
    const target = await pool.query("SELECT id FROM users WHERE id = $1 LIMIT 1", [targetId]);
    if (!target.rowCount) return res.status(404).json({ error: "Account not found." });
    await pool.query(
      `INSERT INTO user_reports (reporter_id, reported_user_id, reason, details)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (reporter_id, reported_user_id)
       DO UPDATE SET reason = EXCLUDED.reason, details = EXCLUDED.details, status = 'pending', created_at = NOW()`,
      [req.user.id, targetId, reason, details]
    );
    return res.status(201).json({ ok: true, message: "Thanks. Your account report has been sent for review." });
  } catch (error) {
    console.error("Account report failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't submit this account report right now." });
  }
});

app.get("/api/admin/user-reports", authenticate, async (req, res) => {
  if (!isVerificationAdmin(req)) return res.status(403).json({ error: "Administrator access is required." });
  try {
    const result = await pool.query(
      `SELECT r.id, r.reason, r.details, r.status, r.created_at,
              reporter.id AS reporter_id, reporter.full_name AS reporter_name, reporter.username AS reporter_username,
              target.id AS reported_user_id, target.full_name AS reported_name, target.username AS reported_username
       FROM user_reports r
       JOIN users reporter ON reporter.id = r.reporter_id
       JOIN users target ON target.id = r.reported_user_id
       ORDER BY CASE WHEN r.status = 'pending' THEN 0 WHEN r.status = 'reviewing' THEN 1 ELSE 2 END, r.created_at DESC
       LIMIT 100`
    );
    return res.json({ reports: result.rows });
  } catch (error) {
    console.error("Admin account reports fetch failed:", error?.message || error);
    return res.status(500).json({ error: "We couldn't load account reports." });
  }
});

app.patch("/api/admin/user-reports/:id", authenticate, async (req, res) => {
  if (!isVerificationAdmin(req)) return res.status(403).json({ error: "Administrator access is required." });
  const status = String(req.body?.status || "");
  if (!["reviewing", "resolved", "dismissed"].includes(status)) return res.status(400).json({ error: "Choose a valid report status." });
  try {
    const result = await pool.query("UPDATE user_reports SET status = $1 WHERE id = $2 RETURNING id, status", [status, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Account report not found." });
    return res.json({ report: result.rows[0] });
  } catch (error) {
    console.error("Admin account report update failed:", error?.message || error);
    return res.status(500).json({ error: "We couldn't update this account report." });
  }
});

app.get("/api/likes/me", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.id, p.content, p.created_at, u.id AS author_id, u.full_name, u.username,
              (SELECT COUNT(*)::int FROM post_likes pl WHERE pl.post_id = p.id) AS likes,
              (SELECT COUNT(*)::int FROM post_comments pc WHERE pc.post_id = p.id) AS comments,
              (SELECT COUNT(*)::int FROM post_reposts pr WHERE pr.post_id = p.id) AS reposts,
              EXISTS(SELECT 1 FROM post_reposts mine WHERE mine.post_id = p.id AND mine.user_id = $1) AS is_reposted
       FROM post_likes mine JOIN posts p ON p.id = mine.post_id JOIN users u ON u.id = p.user_id
       WHERE mine.user_id = $1
         AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))
       ORDER BY mine.created_at DESC LIMIT 200`,
      [req.user.id]
    );
    return res.json({ posts: result.rows.map(row => ({
      id: row.id, text: String(row.content || "").trim(), name: row.full_name, handle: "@" + row.username,
      time: new Date(row.created_at).toLocaleString(),
      initials: row.full_name.split(/\s+/).map(part => part[0]).join("").slice(0, 2).toUpperCase(),
      tone: "lavender", likes: row.likes || 0, comments: row.comments || 0,
      reposts: row.reposts || 0, isLiked: true, isReposted: row.is_reposted === true,
      topic: "Community", authorId: row.author_id
    })) });
  } catch (error) {
    console.error("Liked posts fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load liked posts right now." });
  }
});

app.get("/api/comments/me", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT c.id, c.content, c.created_at, p.id AS post_id, p.content AS post_content,
              u.full_name AS post_author_name, u.username AS post_author_username
       FROM post_comments c
       JOIN posts p ON p.id = c.post_id
       JOIN users u ON u.id = p.user_id
       WHERE c.user_id = $1
         AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))
       ORDER BY c.created_at DESC
       LIMIT 200`,
      [req.user.id]
    );
    return res.json({ replies: result.rows });
  } catch (error) {
    console.error("My replies fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load your replies right now." });
  }
});

app.get("/api/saved", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.id, p.content, p.created_at, u.id AS author_id, u.full_name, u.username, u.avatar_url, u.is_verified,
              (SELECT COUNT(*)::int FROM post_likes pl WHERE pl.post_id = p.id) AS likes,
              (SELECT COUNT(*)::int FROM post_comments pc WHERE pc.post_id = p.id) AS comments,
              EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id = p.id AND mine.user_id = $1) AS is_liked
       FROM saved_posts sp JOIN posts p ON p.id = sp.post_id JOIN users u ON u.id = p.user_id
       WHERE sp.user_id = $1 ORDER BY sp.created_at DESC LIMIT 200`,
      [req.user.id]
    );
    return res.json({ posts: result.rows.map(row => ({
      id: row.id, text: String(row.content || "").trim(), name: row.full_name, handle: "@" + row.username,
      time: new Date(row.created_at).toLocaleString(),
      initials: row.full_name.split(/\s+/).map(part => part[0]).join("").slice(0, 2).toUpperCase(),
      tone: "lavender", likes: row.likes || 0, comments: row.comments || 0,
      isLiked: row.is_liked === true, topic: "Community", authorId: row.author_id
    })) });
  } catch (error) {
    console.error("Saved posts fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load saved posts right now." });
  }
});

app.post("/api/posts/:id/save", authenticate, async (req, res) => {
  const saved = req.body?.saved === true;
  try {
    const post = await pool.query("SELECT id FROM posts WHERE id = $1 LIMIT 1", [req.params.id]);
    if (!post.rowCount) return res.status(404).json({ error: "Post not found." });
    if (saved) {
      await pool.query("INSERT INTO saved_posts (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, req.params.id]);
    } else {
      await pool.query("DELETE FROM saved_posts WHERE user_id = $1 AND post_id = $2", [req.user.id, req.params.id]);
    }
    return res.json({ saved, postId: Number(req.params.id) });
  } catch (error) {
    console.error("Save post failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update saved posts right now." });
  }
});

app.post("/api/posts/:id/like", authenticate, async (req, res) => {
  try {
    const post = await pool.query("SELECT id FROM posts WHERE id = $1 LIMIT 1", [req.params.id]);
    if (!post.rowCount) return res.status(404).json({ error: "Post not found." });
    const existing = await pool.query("SELECT 1 FROM post_likes WHERE user_id = $1 AND post_id = $2 LIMIT 1", [req.user.id, req.params.id]);
    let liked;
    if (existing.rowCount) {
      await pool.query("DELETE FROM post_likes WHERE user_id = $1 AND post_id = $2", [req.user.id, req.params.id]);
      liked = false;
    } else {
      await pool.query("INSERT INTO post_likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, req.params.id]);
      liked = true;
      await pool.query(
        "INSERT INTO notifications (recipient_id, actor_id, type, post_id) SELECT p.user_id, $1, 'like', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1 AND COALESCE((SELECT (preferences->>'notificationsEngagement')::boolean FROM user_settings WHERE user_id = p.user_id), TRUE)",
        [req.user.id, req.params.id]
      );
    }
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM post_likes WHERE post_id = $1", [req.params.id]);
    return res.json({ liked, likes: count.rows[0].count });
  } catch (error) {
    console.error("Post like failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update that like right now." });
  }
});

app.get("/api/posts/:id/comments", authenticate, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.id, c.content, c.created_at, u.id AS user_id, u.full_name, u.username
      FROM post_comments c JOIN users u ON u.id = c.user_id
      WHERE c.post_id = $1
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 200
    `, [req.params.id]);
    return res.json({ comments: result.rows });
  } catch (error) {
    console.error("Post comments fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load comments right now." });
  }
});

app.post("/api/posts/:id/comments", authenticate, async (req, res) => {
  const content = String(req.body?.content || "").trim();
  if (!content) return res.status(400).json({ error: "Write a comment first." });
  if (content.length > 2000) return res.status(400).json({ error: "Comments must be 2,000 characters or fewer." });
  try {
    const result = await pool.query(`
      INSERT INTO post_comments (post_id, user_id, content)
      SELECT p.id, $2, $3 FROM posts p WHERE p.id = $1
      RETURNING id, post_id, user_id, content, created_at
    `, [req.params.id, req.user.id, content]);
    if (!result.rowCount) return res.status(404).json({ error: "Post not found." });
    await pool.query(
      "INSERT INTO notifications (recipient_id, actor_id, type, post_id) SELECT p.user_id, $1, 'comment', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1 AND COALESCE((SELECT (preferences->>'notificationsEngagement')::boolean FROM user_settings WHERE user_id = p.user_id), TRUE)",
      [req.user.id, req.params.id]
    );
    return res.status(201).json({ comment: { ...result.rows[0], full_name: req.user.full_name, username: req.user.username } });
  } catch (error) {
    console.error("Post comment failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't publish that comment right now." });
  }
});

app.get("/api/users", authenticate, async (req, res) => {
  const search = String(req.query.search || "").trim().slice(0, 80);
  if (search && search.length < 2) return res.json({ users: [] });
  try {
    const result = await pool.query(
      `SELECT u.id, u.full_name, u.username, u.bio, u.avatar_url, u.is_verified,
              EXISTS(SELECT 1 FROM user_follows mine WHERE mine.follower_id = $1 AND mine.followed_id = u.id) AS is_following,
              (SELECT COUNT(*)::int FROM user_follows followers WHERE followers.followed_id = u.id) AS followers_count,
              (SELECT COUNT(*)::int FROM user_follows following WHERE following.follower_id = u.id) AS following_count
       FROM users u
       WHERE u.id <> $1
         AND ($2::text = '' OR u.full_name ILIKE $3 OR u.username ILIKE $3)
         AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))
       ORDER BY EXISTS(SELECT 1 FROM user_follows prioritized WHERE prioritized.follower_id = $1 AND prioritized.followed_id = u.id) DESC, followers_count DESC, u.created_at DESC
       LIMIT 30`,
      [req.user.id, search, "%" + search + "%"]
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error("User search failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't search accounts right now." });
  }
});

app.get("/api/users/:id/profile", authenticate, async (req, res) => {
  const targetId = String(req.params.id || "");
  if (!/^\d+$/.test(targetId)) return res.status(400).json({ error: "Choose a valid account." });
  if (targetId === String(req.user.id)) return res.json({ profile: req.user, isFollowing: false, followsYou: false, posts: [] });
  try {
    const blocked = await pool.query(
      "SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1",
      [req.user.id, targetId]
    );
    if (blocked.rowCount) return res.status(403).json({ error: "This profile isn't available." });
    const result = await pool.query(
      `SELECT u.id, u.email, u.full_name, u.username, u.bio, u.avatar_url, u.created_at,
              EXISTS(SELECT 1 FROM user_follows f WHERE f.follower_id = $1 AND f.followed_id = u.id) AS is_following,
              EXISTS(SELECT 1 FROM user_follows f WHERE f.follower_id = u.id AND f.followed_id = $1) AS follows_you,
              (SELECT COUNT(*)::int FROM user_follows f WHERE f.followed_id = u.id) AS followers_count,
              (SELECT COUNT(*)::int FROM user_follows f WHERE f.follower_id = u.id) AS following_count
       FROM users u WHERE u.id = $2 LIMIT 1`,
      [req.user.id, targetId]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Account not found." });
    const row = result.rows[0];
    const postsResult = await pool.query(
      `SELECT p.id, p.content, p.created_at, u.id AS author_id, u.full_name, u.username, u.avatar_url,
              (SELECT COUNT(*)::int FROM post_likes pl WHERE pl.post_id = p.id) AS likes,
              (SELECT COUNT(*)::int FROM post_comments pc WHERE pc.post_id = p.id) AS comments,
              (SELECT COUNT(*)::int FROM post_reposts pr WHERE pr.post_id = p.id) AS reposts,
              EXISTS(SELECT 1 FROM post_likes mine WHERE mine.post_id = p.id AND mine.user_id = $1) AS is_liked,
              EXISTS(SELECT 1 FROM post_reposts mine WHERE mine.post_id = p.id AND mine.user_id = $1) AS is_reposted
       FROM posts p JOIN users u ON u.id = p.user_id
       WHERE p.user_id = $2
       ORDER BY p.created_at DESC, p.id DESC LIMIT 100`,
      [req.user.id, targetId]
    );
    const posts = postsResult.rows.map(post => ({
      id: post.id, text: post.content, name: post.full_name, handle: "@" + post.username,
      time: new Date(post.created_at).toLocaleString(),
      initials: String(post.full_name || post.username).split(/\s+/).map(part => part[0]).join("").slice(0, 2).toUpperCase(),
      tone: "lavender", likes: post.likes || 0, comments: post.comments || 0, reposts: post.reposts || 0,
      isLiked: post.is_liked === true, isReposted: post.is_reposted === true, topic: "Community", authorId: post.author_id, is_verified: post.is_verified === true
    }));
    return res.json({
      profile: publicUser(row),
      isFollowing: row.is_following === true,
      followsYou: row.follows_you === true,
      followersCount: Number(row.followers_count || 0),
      followingCount: Number(row.following_count || 0),
      posts
    });
  } catch (error) {
    console.error("User profile fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load this profile right now." });
  }
});

app.get("/api/blocks/me", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.full_name, u.username, u.bio, u.avatar_url
       FROM user_blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`,
      [req.user.id]
    );
    return res.json({ users: result.rows });
  } catch (error) {
    console.error("Blocked list fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load blocked accounts right now." });
  }
});

app.post("/api/users/:id/block", authenticate, async (req, res) => {
  const targetId = String(req.params.id || "");
  const blocked = req.body?.blocked === true;
  if (!/^\d+$/.test(targetId) || targetId === String(req.user.id)) {
    return res.status(400).json({ error: "Choose a valid account to block." });
  }
  try {
    const target = await pool.query("SELECT id FROM users WHERE id = $1 LIMIT 1", [targetId]);
    if (!target.rowCount) return res.status(404).json({ error: "Account not found." });
    if (blocked) {
      await pool.query("INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, targetId]);
      await pool.query("DELETE FROM user_follows WHERE (follower_id = $1 AND followed_id = $2) OR (follower_id = $2 AND followed_id = $1)", [req.user.id, targetId]);
    } else {
      await pool.query("DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2", [req.user.id, targetId]);
    }
    return res.json({ ok: true, blocked, userId: Number(targetId) });
  } catch (error) {
    console.error("Block update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update blocked accounts right now." });
  }
});

app.post("/api/users/:id/follow", authenticate, async (req, res) => {
  const targetId = String(req.params.id || "");
  if (!/^\d+$/.test(targetId) || targetId === String(req.user.id)) {
    return res.status(400).json({ error: "Choose a valid account to follow." });
  }
  try {
    const target = await pool.query("SELECT id FROM users WHERE id = $1 LIMIT 1", [targetId]);
    if (!target.rowCount) return res.status(404).json({ error: "Account not found." });
    const existing = await pool.query("SELECT 1 FROM user_follows WHERE follower_id = $1 AND followed_id = $2", [req.user.id, targetId]);
    let following;
    if (existing.rowCount) {
      await pool.query("DELETE FROM user_follows WHERE follower_id = $1 AND followed_id = $2", [req.user.id, targetId]);
      following = false;
    } else {
      await pool.query("INSERT INTO user_follows (follower_id, followed_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, targetId]);
      const blocked = await pool.query("SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1) LIMIT 1", [req.user.id,targetId]);
      if (!blocked.rowCount) { const a=BigInt(req.user.id)<BigInt(targetId)?req.user.id:targetId; const b=BigInt(req.user.id)<BigInt(targetId)?targetId:req.user.id; await pool.query("INSERT INTO conversations (user_a_id,user_b_id) VALUES ($1,$2) ON CONFLICT (user_a_id,user_b_id) DO NOTHING",[String(a),String(b)]); }
      following = true;
      await pool.query(
        "INSERT INTO notifications (recipient_id, actor_id, type) SELECT $1, $2, 'follow' WHERE COALESCE((SELECT (preferences->>'notificationsFollowers')::boolean FROM user_settings WHERE user_id = $1), TRUE)",
        [targetId, req.user.id]
      );
    }
    const counts = await pool.query(
      "SELECT (SELECT COUNT(*)::int FROM user_follows WHERE follower_id = $1) AS following_count, (SELECT COUNT(*)::int FROM user_follows WHERE followed_id = $1) AS followers_count",
      [targetId]
    );
    return res.json({ following, userId: Number(targetId), followersCount: counts.rows[0].followers_count, myFollowingCount: (await pool.query("SELECT COUNT(*)::int AS count FROM user_follows WHERE follower_id = $1", [req.user.id])).rows[0].count });
  } catch (error) {
    console.error("Follow update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update that connection right now." });
  }
});

app.get("/api/follows/me", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.full_name, u.username, u.bio, u.avatar_url
       FROM user_follows f JOIN users u ON u.id = f.followed_id
       WHERE f.follower_id = $1 ORDER BY f.created_at DESC`,
      [req.user.id]
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error("Following list fetch failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't load your connections right now." });
  }
});

app.get("/api/communities", authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT c.id, c.name, c.description, c.created_at, u.full_name AS creator_name,
              (SELECT COUNT(*)::int FROM community_memberships cm WHERE cm.community_id = c.id) AS member_count,
              EXISTS(SELECT 1 FROM community_memberships mine WHERE mine.community_id = c.id AND mine.user_id = $1) AS is_member
       FROM communities c JOIN users u ON u.id = c.creator_id
       ORDER BY member_count DESC, c.created_at DESC, c.id DESC LIMIT 100`,
      [req.user.id]
    );
    return res.json({ communities: result.rows });
  } catch (error) {
    console.error("Communities fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load communities right now." });
  }
});

app.post("/api/communities", authenticate, async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const description = String(req.body?.description || "").trim();
  if (name.length < 3 || name.length > 70) return res.status(400).json({ error: "Community name must be 3–70 characters." });
  if (description.length < 10 || description.length > 300) return res.status(400).json({ error: "Description must be 10–300 characters." });
  try {
    const result = await pool.query(
      "INSERT INTO communities (creator_id, name, description) VALUES ($1, $2, $3) RETURNING id, name, description, created_at",
      [req.user.id, name, description]
    );
    await pool.query("INSERT INTO community_memberships (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [result.rows[0].id, req.user.id]);
    return res.status(201).json({ community: { ...result.rows[0], creator_name: req.user.full_name, member_count: 1, is_member: true } });
  } catch (error) {
    console.error("Community creation failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't create this community right now." });
  }
});

app.post("/api/communities/:id/join", authenticate, async (req, res) => {
  const communityId = String(req.params.id || "");
  if (!/^\d+$/.test(communityId)) return res.status(400).json({ error: "Choose a valid community." });
  try {
    const found = await pool.query("SELECT id, creator_id FROM communities WHERE id = $1 LIMIT 1", [communityId]);
    if (!found.rowCount) return res.status(404).json({ error: "Community not found." });
    const existing = await pool.query("SELECT 1 FROM community_memberships WHERE community_id = $1 AND user_id = $2", [communityId, req.user.id]);
    const joined = !existing.rowCount;
    if (joined) {
      await pool.query("INSERT INTO community_memberships (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [communityId, req.user.id]);
      const creatorId = found.rows[0].creator_id;
      if (String(creatorId) !== String(req.user.id)) {
        await pool.query(
          `INSERT INTO notifications (recipient_id, actor_id, type)
           SELECT $1, $2, 'community'
           WHERE COALESCE((SELECT (preferences->>'notificationsCommunities')::boolean FROM user_settings WHERE user_id = $1), TRUE)`,
          [creatorId, req.user.id]
        );
      }
    } else {
      await pool.query("DELETE FROM community_memberships WHERE community_id = $1 AND user_id = $2", [communityId, req.user.id]);
    }
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM community_memberships WHERE community_id = $1", [communityId]);
    return res.json({ joined, member_count: count.rows[0].count });
  } catch (error) {
    console.error("Community membership update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update community membership right now." });
  }
});

app.get("/api/conversations", authenticate, async (req, res) => {
  const includeArchived = String(req.query.archived || "false") === "true";
  try {
    // Backfill conversation records for existing follow connections so both
    // accounts can open the same chat, including follows created before messaging shipped.
    await pool.query(
      `INSERT INTO conversations (user_a_id, user_b_id)
       SELECT LEAST(f.follower_id, f.followed_id), GREATEST(f.follower_id, f.followed_id)
       FROM user_follows f
       WHERE (f.follower_id = $1 OR f.followed_id = $1)
         AND f.follower_id <> f.followed_id
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks b
           WHERE (b.blocker_id = f.follower_id AND b.blocked_id = f.followed_id)
              OR (b.blocker_id = f.followed_id AND b.blocked_id = f.follower_id)
         )
       ON CONFLICT (user_a_id, user_b_id) DO NOTHING`,
      [req.user.id]
    );
    const result = await pool.query(
      `SELECT c.id,
              CASE WHEN c.user_a_id = $1 THEN ub.id ELSE ua.id END AS other_user_id,
              CASE WHEN c.user_a_id = $1 THEN ub.full_name ELSE ua.full_name END AS full_name,
              CASE WHEN c.user_a_id = $1 THEN ub.username ELSE ua.username END AS username,
              CASE WHEN c.user_a_id = $1 THEN ub.avatar_url ELSE ua.avatar_url END AS avatar_url,
              lm.content AS last_message,
              lm.created_at AS last_message_at,
              (a.conversation_id IS NOT NULL) AS archived
       FROM conversations c
       JOIN users ua ON ua.id = c.user_a_id
       JOIN users ub ON ub.id = c.user_b_id
       LEFT JOIN LATERAL (
         SELECT content, created_at FROM direct_messages
         WHERE conversation_id = c.id
         ORDER BY created_at DESC, id DESC LIMIT 1
       ) lm ON TRUE
       LEFT JOIN conversation_archives a ON a.conversation_id = c.id AND a.user_id = $1
       WHERE (c.user_a_id = $1 OR c.user_b_id = $1)
         AND (CASE WHEN $2 THEN a.conversation_id IS NOT NULL ELSE a.conversation_id IS NULL END)
       ORDER BY COALESCE(lm.created_at, c.created_at) DESC, c.id DESC
       LIMIT 100`,
      [req.user.id, includeArchived]
    );
    res.json({ conversations: result.rows });
  } catch (error) {
    console.error("Conversations fetch failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't load your conversations right now." });
  }
});

app.post("/api/conversations", authenticate, async (req, res) => {
  const otherId = String(req.body?.userId || "");
  if (!/^\d+$/.test(otherId) || otherId === String(req.user.id)) {
    return res.status(400).json({ error: "Choose another registered user to start a conversation." });
  }
  try {
    const found = await pool.query("SELECT id FROM users WHERE id = $1 LIMIT 1", [otherId]);
    if (!found.rowCount) return res.status(404).json({ error: "That account could not be found." });
    const blockCheck = await pool.query("SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1", [req.user.id, otherId]);
    if (blockCheck.rowCount) return res.status(403).json({ error: "You can't start a conversation with this account." });
    const a = BigInt(req.user.id) < BigInt(otherId) ? req.user.id : otherId;
    const b = BigInt(req.user.id) < BigInt(otherId) ? otherId : req.user.id;
    await pool.query(
      "INSERT INTO conversations (user_a_id, user_b_id) VALUES ($1, $2) ON CONFLICT (user_a_id, user_b_id) DO NOTHING",
      [String(a), String(b)]
    );
    const result = await pool.query(
      "SELECT id FROM conversations WHERE user_a_id = $1 AND user_b_id = $2 LIMIT 1",
      [String(a), String(b)]
    );
    res.status(201).json({ conversationId: result.rows[0].id });
  } catch (error) {
    console.error("Conversation create failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't start that conversation right now." });
  }
});

app.get("/api/conversations/:id/messages", authenticate, async (req, res) => {
  try {
    const access = await pool.query(
      "SELECT id FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) LIMIT 1",
      [req.params.id, req.user.id]
    );
    if (!access.rowCount) return res.status(404).json({ error: "Conversation not found." });
    const blockCheck = await pool.query("SELECT 1 FROM conversations c WHERE c.id = $1 AND EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $2 AND b.blocked_id = CASE WHEN c.user_a_id = $2 THEN c.user_b_id ELSE c.user_a_id END) OR (b.blocker_id = CASE WHEN c.user_a_id = $2 THEN c.user_b_id ELSE c.user_a_id END AND b.blocked_id = $2))", [req.params.id, req.user.id]);
    if (blockCheck.rowCount) return res.status(403).json({ error: "Messaging is unavailable for this conversation." });
    const result = await pool.query(
      `SELECT m.id, m.content, m.created_at, m.sender_id,
              u.full_name AS sender_name, u.username AS sender_username,
              (SELECT COALESCE(json_agg(json_build_object('reaction', r.reaction, 'count', r.count)), '[]'::json)
               FROM (SELECT reaction, COUNT(*)::int AS count FROM direct_message_reactions WHERE message_id = m.id GROUP BY reaction) r) AS reactions
       FROM direct_messages m JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = $1
       ORDER BY m.created_at ASC, m.id ASC
       LIMIT 200`,
      [req.params.id]
    );
    res.json({ messages: result.rows });
  } catch (error) {
    console.error("Messages fetch failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't load messages right now." });
  }
});

app.post("/api/conversations/:id/messages", authenticate, async (req, res) => {
  const content = String(req.body?.content || "").trim();
  if (!content) return res.status(400).json({ error: "Write a message before sending." });
  if (content.length > 4000) return res.status(400).json({ error: "Messages must be 4,000 characters or fewer." });
  try {
    const access = await pool.query(
      "SELECT id FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) LIMIT 1",
      [req.params.id, req.user.id]
    );
    if (!access.rowCount) return res.status(404).json({ error: "Conversation not found." });
    const blockCheck = await pool.query("SELECT 1 FROM conversations c WHERE c.id = $1 AND EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $2 AND b.blocked_id = CASE WHEN c.user_a_id = $2 THEN c.user_b_id ELSE c.user_a_id END) OR (b.blocker_id = CASE WHEN c.user_a_id = $2 THEN c.user_b_id ELSE c.user_a_id END AND b.blocked_id = $2))", [req.params.id, req.user.id]);
    if (blockCheck.rowCount) return res.status(403).json({ error: "Messaging is unavailable for this conversation." });
    const result = await pool.query(
      `INSERT INTO direct_messages (conversation_id, sender_id, content)
       VALUES ($1, $2, $3)
       RETURNING id, content, created_at, sender_id`,
      [req.params.id, req.user.id, content]
    );
    await pool.query(
      "INSERT INTO notifications (recipient_id, actor_id, type) SELECT recipient.id, $2, 'message' FROM conversations c CROSS JOIN LATERAL (SELECT CASE WHEN c.user_a_id = $2 THEN c.user_b_id ELSE c.user_a_id END AS id) recipient WHERE c.id = $1 AND COALESCE((SELECT (preferences->>'notificationsMessages')::boolean FROM user_settings WHERE user_id = recipient.id), TRUE)",
      [req.params.id, req.user.id]
    );
    const recipient = await pool.query(
      "SELECT u.id, u.email, COALESCE((s.preferences->>'notificationsMessages')::boolean, TRUE) AS email_messages_enabled FROM conversations c JOIN users u ON u.id = CASE WHEN c.user_a_id = $2 THEN c.user_b_id ELSE c.user_a_id END LEFT JOIN user_settings s ON s.user_id = u.id WHERE c.id = $1 LIMIT 1",
      [req.params.id, req.user.id]
    );
    if (recipient.rowCount && recipient.rows[0].email_messages_enabled && canSendMessageEmail(recipient.rows[0].id)) {
      sendAppEmail({
        to: recipient.rows[0].email,
        subject: "You have a new message on Gist-Up",
        text: (req.user.full_name || "Someone") + " sent you a message on Gist-Up. Sign in to your account to read and reply. For privacy, the message itself is not included in this email."
      }).catch(mailError => console.error("Direct message email notification failed:", mailError?.message || "unknown error"));
    }
    res.status(201).json({ message: result.rows[0] });
  } catch (error) {
    console.error("Message send failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't send that message right now." });
  }
});


app.post("/api/conversations/:id/read", authenticate, async (req, res) => {
  try {
    const access = await pool.query("SELECT id FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)", [req.params.id, req.user.id]);
    if (!access.rowCount) return res.status(404).json({ error: "Conversation not found." });
    await pool.query(
      `INSERT INTO direct_message_reads (message_id, user_id)
       SELECT id, $2 FROM direct_messages WHERE conversation_id = $1 AND sender_id <> $2
       ON CONFLICT (message_id, user_id) DO UPDATE SET read_at = NOW()`,
      [req.params.id, req.user.id]
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Message read update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update read status." });
  }
});

app.put("/api/conversations/:id/typing", authenticate, async (req, res) => {
  try {
    const access = await pool.query("SELECT id FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)", [req.params.id, req.user.id]);
    if (!access.rowCount) return res.status(404).json({ error: "Conversation not found." });
    if (req.body?.typing === true) {
      await pool.query(
        "INSERT INTO conversation_typing (conversation_id, user_id, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (conversation_id, user_id) DO UPDATE SET updated_at = NOW()",
        [req.params.id, req.user.id]
      );
    } else {
      await pool.query("DELETE FROM conversation_typing WHERE conversation_id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error("Typing status update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update typing status." });
  }
});

app.get("/api/conversations/:id/activity", authenticate, async (req, res) => {
  try {
    const access = await pool.query(
      "SELECT CASE WHEN user_a_id = $2 THEN user_b_id ELSE user_a_id END AS other_id FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)",
      [req.params.id, req.user.id]
    );
    if (!access.rowCount) return res.status(404).json({ error: "Conversation not found." });
    const otherId = access.rows[0].other_id;
    const [typing, reads] = await Promise.all([
      pool.query("SELECT EXISTS (SELECT 1 FROM conversation_typing WHERE conversation_id = $1 AND user_id = $2 AND updated_at > NOW() - INTERVAL '8 seconds') AS typing", [req.params.id, otherId]),
      pool.query(
        `SELECT COALESCE(MAX(r.read_at), NULL) AS seen_at
         FROM direct_message_reads r JOIN direct_messages m ON m.id = r.message_id
         WHERE m.conversation_id = $1 AND m.sender_id = $2 AND r.user_id = $3`,
        [req.params.id, req.user.id, otherId]
      )
    ]);
    return res.json({ typing: typing.rows[0].typing, seen_at: reads.rows[0].seen_at });
  } catch (error) {
    console.error("Conversation activity fetch failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't load conversation activity." });
  }
});

app.put("/api/messages/:messageId/reaction", authenticate, async (req, res) => {
  const reaction = String(req.body?.reaction || "");
  const allowed = ["👍", "❤️", "😂", "😮", "😢", "🔥"];
  if (reaction && !allowed.includes(reaction)) return res.status(400).json({ error: "Choose a supported reaction." });
  try {
    const access = await pool.query(
      `SELECT m.id, m.conversation_id FROM direct_messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = $1 AND (c.user_a_id = $2 OR c.user_b_id = $2)`,
      [req.params.messageId, req.user.id]
    );
    if (!access.rowCount) return res.status(404).json({ error: "Message not found." });
    if (reaction) {
      await pool.query(
        "INSERT INTO direct_message_reactions (message_id, user_id, reaction) VALUES ($1, $2, $3) ON CONFLICT (message_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction, created_at = NOW()",
        [req.params.messageId, req.user.id, reaction]
      );
    } else {
      await pool.query("DELETE FROM direct_message_reactions WHERE message_id = $1 AND user_id = $2", [req.params.messageId, req.user.id]);
    }
    const result = await pool.query(
      "SELECT reaction, COUNT(*)::int AS count FROM direct_message_reactions WHERE message_id = $1 GROUP BY reaction ORDER BY reaction",
      [req.params.messageId]
    );
    return res.json({ reactions: result.rows });
  } catch (error) {
    console.error("Message reaction update failed:", error?.message || "unknown error");
    return res.status(500).json({ error: "We couldn't update that reaction." });
  }
});

app.patch("/api/conversations/:id/archive", authenticate, async (req, res) => {
  const archived = req.body?.archived === true;
  try {
    const access = await pool.query(
      "SELECT id FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) LIMIT 1",
      [req.params.id, req.user.id]
    );
    if (!access.rowCount) return res.status(404).json({ error: "Conversation not found." });
    if (archived) {
      await pool.query(
        "INSERT INTO conversation_archives (user_id, conversation_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [req.user.id, req.params.id]
      );
    } else {
      await pool.query(
        "DELETE FROM conversation_archives WHERE user_id = $1 AND conversation_id = $2",
        [req.user.id, req.params.id]
      );
    }
    res.json({ ok: true, archived });
  } catch (error) {
    console.error("Conversation archive failed:", error?.message || "unknown error");
    res.status(500).json({ error: "We couldn't update that conversation right now." });
  }
});

app.get("/api/auth/me", authenticate, (req, res) => res.json({ user: req.user }));

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie("gistup_session", { httpOnly: true, secure: isProduction, sameSite: isProduction ? "none" : "lax", path: "/" });
  res.json({ ok: true });
});

app.use(express.static(distDir));
app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(distDir, "index.html"));
});

async function start() {
  if (pool) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id BIGSERIAL PRIMARY KEY,
          full_name VARCHAR(80) NOT NULL,
          email VARCHAR(254) NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS password_reset_tokens (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash CHAR(64) NOT NULL UNIQUE,
          expires_at TIMESTAMPTZ NOT NULL,
          used_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens (user_id, created_at DESC)");
      // Existing accounts remain verified; only newly registered accounts must verify their email.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS email_verification_tokens (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash CHAR(64) NOT NULL UNIQUE,
          expires_at TIMESTAMPTZ NOT NULL,
          used_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS email_verification_tokens_user_idx ON email_verification_tokens (user_id, created_at DESC)");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(30)");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS bio VARCHAR(160) NOT NULL DEFAULT ''");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_url TEXT");
      await pool.query(`
        UPDATE users
        SET username = left(COALESCE(NULLIF(lower(regexp_replace(split_part(email, '@', 1), '[^a-z0-9_]', '', 'g')), ''), 'member'), greatest(1, 30 - length(id::text))) || id::text
        WHERE username IS NULL OR username = ''
      `);
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users (username)");

      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status VARCHAR(20) NOT NULL DEFAULT 'active'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status_reason VARCHAR(500) NOT NULL DEFAULT ''");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status_action VARCHAR(20) NOT NULL DEFAULT 'active'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS account_suspension_until TIMESTAMPTZ");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status_updated_at TIMESTAMPTZ");
      await pool.query("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_account_status_check");
      await pool.query("ALTER TABLE users ADD CONSTRAINT users_account_status_check CHECK (account_status IN ('active','restricted','suspended','banned'))");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS support_requests (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
          sender_name VARCHAR(100) NOT NULL,
          sender_email VARCHAR(254) NOT NULL,
          category VARCHAR(60) NOT NULL,
          subject VARCHAR(140) NOT NULL,
          details VARCHAR(3000) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_review','resolved')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS support_requests_status_created_idx ON support_requests (status, created_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS account_appeals (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          account_status_at_submission VARCHAR(20) NOT NULL,
          reason VARCHAR(2000) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
          reviewer_note VARCHAR(500) NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          reviewed_at TIMESTAMPTZ
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS account_appeals_status_created_idx ON account_appeals (status, created_at ASC)");
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS account_appeals_one_pending_per_user ON account_appeals (user_id) WHERE status = 'pending'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS live_host_eligible BOOLEAN NOT NULL DEFAULT FALSE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS live_age_checked_at TIMESTAMPTZ");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS live_rules_version VARCHAR(30)");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS live_rules_accepted_at TIMESTAMPTZ");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS verification_applications (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          reason VARCHAR(1000) NOT NULL,
          public_links VARCHAR(1000) NOT NULL DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
          reviewer_note VARCHAR(500) NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          reviewed_at TIMESTAMPTZ
        )
      `);
      await pool.query("ALTER TABLE verification_applications DROP CONSTRAINT IF EXISTS verification_applications_status_check");
      await pool.query("ALTER TABLE verification_applications ADD CONSTRAINT verification_applications_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'revoked'))");
      await pool.query("CREATE INDEX IF NOT EXISTS verification_applications_status_created_idx ON verification_applications (status, created_at ASC)");
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS verification_applications_one_pending_per_user ON verification_applications (user_id) WHERE status = 'pending'");

      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_settings (
          user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS posts (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 5000),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("ALTER TABLE posts ADD COLUMN IF NOT EXISTS image_url TEXT");
      await pool.query("ALTER TABLE posts ADD COLUMN IF NOT EXISTS video_url TEXT");
      await pool.query("CREATE INDEX IF NOT EXISTS posts_created_at_idx ON posts (created_at DESC, id DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_follows (
          follower_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          followed_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (follower_id, followed_id),
          CHECK (follower_id <> followed_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS user_follows_followed_idx ON user_follows (followed_id, created_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS communities (
          id BIGSERIAL PRIMARY KEY,
          creator_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name VARCHAR(70) NOT NULL,
          description VARCHAR(300) NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS communities_name_unique ON communities (lower(name))");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS community_memberships (
          community_id BIGINT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (community_id, user_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS community_memberships_user_idx ON community_memberships (user_id, joined_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_blocks (
          blocker_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          blocked_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (blocker_id, blocked_id),
          CHECK (blocker_id <> blocked_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS user_blocks_blocked_idx ON user_blocks (blocked_id, blocker_id)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS post_likes (
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          post_id BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, post_id)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS post_comments (
          id BIGSERIAL PRIMARY KEY,
          post_id BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 2000),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS post_comments_post_created_idx ON post_comments (post_id, created_at, id)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS post_reposts (
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          post_id BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, post_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS post_reposts_post_created_idx ON post_reposts (post_id, created_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS saved_posts (
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          post_id BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, post_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS saved_posts_user_created_idx ON saved_posts (user_id, created_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS notifications (
          id BIGSERIAL PRIMARY KEY,
          recipient_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          actor_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
          type VARCHAR(20) NOT NULL CHECK (type IN ('follow', 'like', 'comment', 'message')),
          post_id BIGINT REFERENCES posts(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          is_read BOOLEAN NOT NULL DEFAULT FALSE
        )
      `);
      await pool.query("ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check");
      await pool.query("ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN ('follow', 'like', 'comment', 'message', 'repost', 'community'))");
      await pool.query("CREATE INDEX IF NOT EXISTS notifications_recipient_idx ON notifications (recipient_id, created_at DESC, id DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS post_reports (
          id BIGSERIAL PRIMARY KEY,
          reporter_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          post_id BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          reason VARCHAR(40) NOT NULL CHECK (reason IN ('Spam', 'Harassment or bullying', 'Hate or abuse', 'False information', 'Other')),
          details VARCHAR(500) NOT NULL DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewing', 'resolved', 'dismissed')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (reporter_id, post_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS post_reports_status_created_idx ON post_reports (status, created_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_reports (
          id BIGSERIAL PRIMARY KEY,
          reporter_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          reported_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          reason VARCHAR(40) NOT NULL CHECK (reason IN ('Spam', 'Harassment or bullying', 'Hate or abuse', 'Impersonation', 'Other')),
          details VARCHAR(500) NOT NULL DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewing', 'resolved', 'dismissed')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (reporter_id, reported_user_id),
          CHECK (reporter_id <> reported_user_id)
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS user_reports_status_created_idx ON user_reports (status, created_at DESC)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ad_campaigns (
          id BIGSERIAL PRIMARY KEY,
          advertiser_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name VARCHAR(100) NOT NULL,
          goal VARCHAR(40) NOT NULL,
          daily_budget NUMERIC(12, 2) NOT NULL CHECK (daily_budget > 0),
          audience VARCHAR(240) NOT NULL DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_review', 'approved', 'rejected', 'paused')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS ad_campaigns_advertiser_created_idx ON ad_campaigns (advertiser_id, created_at DESC)");
      await pool.query("ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS review_note VARCHAR(500) NOT NULL DEFAULT ''");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS conversations (
          id BIGSERIAL PRIMARY KEY,
          user_a_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          user_b_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CHECK (user_a_id < user_b_id),
          UNIQUE (user_a_id, user_b_id)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS direct_messages (
          id BIGSERIAL PRIMARY KEY,
          conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      await pool.query("CREATE INDEX IF NOT EXISTS direct_messages_conversation_idx ON direct_messages (conversation_id, created_at, id)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS direct_message_reads (
          message_id BIGINT NOT NULL REFERENCES direct_messages(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (message_id, user_id)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS direct_message_reactions (
          message_id BIGINT NOT NULL REFERENCES direct_messages(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          reaction VARCHAR(16) NOT NULL CHECK (reaction IN ('👍','❤️','😂','😮','😢','🔥')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (message_id, user_id)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS conversation_typing (
          conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (conversation_id, user_id)
        )
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS conversation_archives (
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, conversation_id)
        )
      `);


      await pool.query(`
        CREATE TABLE IF NOT EXISTS live_sessions (
          id BIGSERIAL PRIMARY KEY,
          host_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          viewer_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
          title VARCHAR(100) NOT NULL DEFAULT 'Private Gist-Up Live',
          invite_code VARCHAR(8) NOT NULL UNIQUE,
          status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS live_sessions_active_idx ON live_sessions (status, expires_at)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS live_participants (
          session_id BIGINT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          left_at TIMESTAMPTZ,
          PRIMARY KEY (session_id, user_id)
        )
      `);
      await pool.query("ALTER TABLE live_participants ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()");
      await pool.query("CREATE INDEX IF NOT EXISTS live_participants_active_idx ON live_participants (session_id, left_at, last_seen_at)");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS live_signals (
          id BIGSERIAL PRIMARY KEY,
          session_id BIGINT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
          sender_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          signal_type VARCHAR(10) NOT NULL CHECK (signal_type IN ('offer', 'answer', 'ice')),
          payload JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("ALTER TABLE live_signals ADD COLUMN IF NOT EXISTS recipient_user_id BIGINT REFERENCES users(id) ON DELETE CASCADE");
      await pool.query("CREATE INDEX IF NOT EXISTS live_signals_session_idx ON live_signals (session_id, id)");
      await pool.query("CREATE INDEX IF NOT EXISTS live_signals_recipient_idx ON live_signals (session_id, recipient_user_id, id)");
      await pool.query(`CREATE TABLE IF NOT EXISTS live_battles (
        session_id BIGINT PRIMARY KEY REFERENCES live_sessions(id) ON DELETE CASCADE,
        status VARCHAR(12) NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','live','ended')),
        purple_score INTEGER NOT NULL DEFAULT 0 CHECK (purple_score >= 0),
        pink_score INTEGER NOT NULL DEFAULT 0 CHECK (pink_score >= 0),
        started_at TIMESTAMPTZ,
        ends_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS live_battle_points (
        id BIGSERIAL PRIMARY KEY,
        session_id BIGINT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query("CREATE INDEX IF NOT EXISTS live_battle_points_user_recent_idx ON live_battle_points (session_id, user_id, created_at DESC)");
      await pool.query(`CREATE TABLE IF NOT EXISTS live_battle_gifts (
        id BIGSERIAL PRIMARY KEY,
        session_id BIGINT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
        sender_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        gift_type VARCHAR(16) NOT NULL CHECK (gift_type IN ('heart','rose','star','fire')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query("CREATE INDEX IF NOT EXISTS live_battle_gifts_session_idx ON live_battle_gifts (session_id, id DESC)");




      await pool.query(`CREATE TABLE IF NOT EXISTS public_live_rooms (
        id BIGSERIAL PRIMARY KEY, host_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(100) NOT NULL DEFAULT 'Gist-Up Live',
        status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
        comments_enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), ended_at TIMESTAMPTZ
      )`);
      await pool.query("ALTER TABLE public_live_rooms ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()");
      await pool.query("CREATE INDEX IF NOT EXISTS public_live_rooms_active_idx ON public_live_rooms (status, created_at DESC)");
      await pool.query(`CREATE TABLE IF NOT EXISTS public_live_viewers (
        room_id BIGINT NOT NULL REFERENCES public_live_rooms(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        removed_at TIMESTAMPTZ, PRIMARY KEY (room_id, user_id)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS public_live_messages (
        id BIGSERIAL PRIMARY KEY, room_id BIGINT NOT NULL REFERENCES public_live_rooms(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message_type VARCHAR(12) NOT NULL CHECK (message_type IN ('comment','reaction')),
        body VARCHAR(300) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query("CREATE INDEX IF NOT EXISTS public_live_messages_room_idx ON public_live_messages (room_id, id)");
      await pool.query(`CREATE TABLE IF NOT EXISTS public_live_likes (
        room_id BIGINT NOT NULL REFERENCES public_live_rooms(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        like_count INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (room_id,user_id)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS public_live_signals (
        id BIGSERIAL PRIMARY KEY, room_id BIGINT NOT NULL REFERENCES public_live_rooms(id) ON DELETE CASCADE,
        sender_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        signal_type VARCHAR(10) NOT NULL CHECK (signal_type IN ('offer','answer','ice')),
        payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query("CREATE INDEX IF NOT EXISTS public_live_signals_recipient_idx ON public_live_signals (room_id, recipient_user_id, id)");

      await pool.query(`CREATE TABLE IF NOT EXISTS gist_coin_wallets (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
        creator_credits BIGINT NOT NULL DEFAULT 0 CHECK (creator_credits >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS gist_coin_transactions (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        counterparty_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
        transaction_type VARCHAR(24) NOT NULL CHECK (transaction_type IN ('demo_grant','gift_sent','gift_received')),
        amount BIGINT NOT NULL CHECK (amount > 0),
        balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
        reference_key VARCHAR(120) UNIQUE,
        description VARCHAR(180) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query("CREATE INDEX IF NOT EXISTS gist_coin_transactions_user_idx ON gist_coin_transactions (user_id, id DESC)");
      console.log("Gist Up database schema is ready.");
    } catch (error) {
      console.error("Could not initialize database:", error?.message || "unknown error");
    }
  }
  app.listen(PORT, "0.0.0.0", () => console.log(`Gist Up server listening on port ${PORT}`));
}

start();

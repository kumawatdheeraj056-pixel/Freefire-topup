const CATALOG = {
  "ff-100": { diamonds: 100, price: 68 },
  "ff-310": { diamonds: 310, price: 191 },
  "ff-520": { diamonds: 520, price: 290 },
  "ff-1060": { diamonds: 1060, price: 654 },
  "ff-weekly-lite": { label: "Weekly Membership Lite", type: "membership", duration: "7 days", price: 39 },
  "ff-weekly": { label: "Weekly Membership", type: "membership", duration: "7 days", price: 135 },
  "ff-weekly-card": { label: "Weekly Membership Card", type: "membership", duration: "7 days", price: 143 },
  "ff-monthly": { label: "Monthly Membership Card", type: "membership", duration: "30 days", price: 639 }
};
const PAY_METHODS = new Set(["UPI", "PhonePe", "Google Pay", "Paytm"]);
const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers });
const clean = (v, n = 100) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
async function allowRequest(request, env, bucket, limit, ttlSeconds) {
  if (!env.ORDERS) return true;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  const fingerprint = Array.from(new Uint8Array(digest).slice(0, 12), b => b.toString(16).padStart(2, "0")).join("");
  const key = "rate:" + bucket + ":" + fingerprint;
  const count = Number(await env.ORDERS.get(key) || 0);
  if (count >= limit) return false;
  await env.ORDERS.put(key, String(count + 1), { expirationTtl: ttlSeconds });
  return true;
}
const esc = v => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram bot token missing");
  const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error(d.description || "Telegram request failed");
  return d.result;
}

async function lookupProvider(endpoint, uid, region) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 7000);
  try {
    const r = await fetch(endpoint, {
      headers: { accept: "application/json", "cache-control": "no-cache" },
      signal: ac.signal
    });
    const d = await r.json().catch(() => ({}));
    // A provider endpoint 404 is not proof that a player UID is invalid; it may mean the route is unavailable.
    if (!r.ok) throw new Error("provider_http_" + r.status);

    const candidates = [
      d?.basicInfo, d?.AccountInfo, d?.accountInfo, d?.playerInfo,
      d?.data?.basicInfo, d?.data?.AccountInfo, d?.data?.accountInfo,
      d?.data?.playerInfo, d?.player, d?.data?.player, d?.data, d
    ].filter(x => x && typeof x === "object");
    for (const p of candidates) {
      const accountId = String(
        p.accountId ?? p.accountID ?? p.account_id ?? p.uid ??
        p.userId ?? p.player_id ?? p.playerId ?? ""
      ).trim();
      const nickname = p.nickname ?? p.nickName ?? p.NickName ??
        p.name ?? p.username ?? p.playerName ?? p.AccountName ??
        p.accountName ?? p.player?.nickname;
      if (accountId === uid && typeof nickname === "string" && nickname.trim()) {
        const name = nickname.trim().slice(0, 80);
        return {
          status: "VALID", uid, accountId, nickname: name, username: name,
          region: p.region ?? p.AccountRegion ?? region,
          level: Number.isFinite(Number(p.level ?? p.playerLevel ?? p.AccountLevel))
            ? Number(p.level ?? p.playerLevel ?? p.AccountLevel) : null,
          message: "UID verified."
        };
      }
    }
    const code = String(d?.code ?? d?.errorCode ?? d?.status ?? "").toUpperCase();
    const msg = String(d?.message ?? d?.error ?? d?.reason ?? "").toLowerCase();
    if (["RES_001", "NOT_FOUND", "INVALID_UID", "PLAYER_NOT_FOUND"].includes(code) ||
        /not found|does not exist|invalid uid|player not exist|account not found/.test(msg)) {
      return { status: "INVALID", uid, message: "Provider confirmed the UID does not exist." };
    }
    throw new Error("provider_schema_or_unavailable");
  } finally { clearTimeout(timer); }
}
async function playerInfo(url) {
  const uid = url.searchParams.get("uid") || "";
  const region = (url.searchParams.get("region") || "ind").toLowerCase().slice(0, 12);
  if (!/^\d{8,12}$/.test(uid)) return json({ status: "INVALID", uid, message: "UID must contain 8–12 digits." }, 400);
  const urls = [
    // Documented lightweight endpoint returns player_id + nickname and auto-detects region.
    "https://api2.nftoken.info/checkbanned?id=" + encodeURIComponent(uid),
    "https://api2.nftoken.info/player-info?uid=" + encodeURIComponent(uid),
    "https://api2.nftoken.info/get?uid=" + encodeURIComponent(uid) + "&region=" + encodeURIComponent(region),
    "https://glob-info2.vercel.app/info?uid=" + encodeURIComponent(uid)
  ];
  // Never label a UID invalid because one provider is down or has a missing route.
  // Require explicit "not found" confirmation from two distinct provider hosts.
  const invalidHosts = new Set();
  for (const endpoint of urls) {
    try {
      const result = await lookupProvider(endpoint, uid, region);
      if (result.status === "VALID") return json(result);
      if (result.status === "INVALID") invalidHosts.add(new URL(endpoint).hostname);
    } catch (e) { console.error("UID provider failed:", endpoint.split("/")[2], e.message); }
  }
  if (invalidHosts.size >= 2) return json({ status: "INVALID", uid, nickname: null, username: null, message: "UID not found. Check the UID and selected region." });
  return json({ status: "UNKNOWN", uid, nickname: null, username: null, message: "Player lookup is temporarily unavailable. Please retry." }, 503);
}
async function webhookSecret(env) {
  const data = new TextEncoder().encode("topupvault-webhook-v2:" + env.TELEGRAM_BOT_TOKEN);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
async function ensureWebhook(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID || !env.ORDERS) return false;
  const target = new URL("/api/telegram-webhook/v2", env.PUBLIC_URL || request.url).toString();
  try {
    const info = await tg(env, "getWebhookInfo", {});
    const secret = await webhookSecret(env);
    const fingerprintBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    const fingerprint = Array.from(new Uint8Array(fingerprintBytes), b => b.toString(16).padStart(2, "0")).join("");
    const savedFingerprint = await env.ORDERS.get("meta:telegram-webhook-fingerprint");
    if (info.url !== target || savedFingerprint !== fingerprint) {
      await tg(env, "setWebhook", { url: target, secret_token: secret, allowed_updates: ["callback_query"], max_connections: 1 });
      await env.ORDERS.put("meta:telegram-webhook-fingerprint", fingerprint);
    }
    return true;
  } catch (e) {
    console.error("Telegram webhook setup:", e.message);
    return false;
  }
}
async function payConfig(request, env) {
  const ready = await ensureWebhook(request, env);
  return json({ ok: true, verification: ready, upiId: env.UPI_ID || "topupvault@axl", payeeName: env.PAYEE_NAME || "TopupVault" });
}

function orderText(o) {
  const p = CATALOG[o.packageId];
  const item = p.type === "membership" ? p.label + " (" + p.duration + ")" : p.diamonds + " 💎";
  return [
    "💎 <b>New TopupVault order</b>",
    "Order: <code>" + esc(o.id) + "</code>",
    "Item: " + item + " — <b>₹" + o.amount + "</b>",
    "UID: <code>" + esc(o.uid) + "</code> (" + esc(o.region) + ")",
    o.nickname ? "Nick: " + esc(o.nickname) : null,
    "Via: " + esc(o.paymentMethod),
    "UTR: <code>" + esc(o.utr) + "</code>",
    "Status: ⏳ PENDING — check your UPI app and confirm the money arrived before approving.",
    "Time: " + new Date(o.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST"
  ].filter(Boolean).join("\n");
}

async function createOrder(request, env) {
  if (!(await allowRequest(request, env, "order", 5, 600))) return json({ ok: false, message: "Too many order attempts. Please wait a few minutes and try again." }, 429);
  if (!(await ensureWebhook(request, env))) return json({ ok: false, message: "Payment approval service is unavailable. No payment was marked successful." }, 503);
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, message: "Invalid request body." }, 400); }
  const packageId = String(b.packageId || ""), pack = CATALOG[packageId];
  const uid = String(b.uid || ""), utr = String(b.utr || "");
  const region = clean(b.region || "India", 32), nickname = clean(b.nickname || "", 40);
  const paymentMethod = String(b.paymentMethod || "UPI");
  if (!pack) return json({ ok: false, message: "Unknown package." }, 400);
  if (!/^\d{8,12}$/.test(uid)) return json({ ok: false, message: "Invalid Free Fire UID." }, 400);
  if (!PAY_METHODS.has(paymentMethod)) return json({ ok: false, message: "Invalid payment method." }, 400);
  if (!/^\d{12}$/.test(utr)) return json({ ok: false, field: "utr", message: "The UTR must be exactly 12 digits." }, 400);
  const utrKey = "utr:" + utr;
  if (await env.ORDERS.get(utrKey)) return json({ ok: false, field: "utr", message: "This UTR has already been used for another order." }, 409);
  const id = "FF-" + Date.now().toString(36).toUpperCase() + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase();
  const order = { id, status: "pending", packageId, amount: pack.price, uid, region, nickname, paymentMethod, utr, adConsent: b.adConsent === true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  if (order.adConsent === true) {
  order.metaUserData = {
    client_user_agent: request.headers.get("User-Agent") || "",
    client_ip_address: request.headers.get("CF-Connecting-IP") || ""
  };

  const cookies = request.headers.get("Cookie") || "";

  for (const name of ["_fbp", "_fbc"]) {
    const value = cookies.split(";")
      .map(v => v.trim())
      .find(v => v.startsWith(name + "="));

    if (value) {
      order.metaUserData[name.slice(1)] =
        value.slice(name.length + 1);
    }
  }
}
  await env.ORDERS.put("order:" + id, JSON.stringify(order), { expirationTtl: 7776000 });
  await env.ORDERS.put(utrKey, id, { expirationTtl: 7776000 });
  try {
    const ids = String(env.TELEGRAM_CHAT_ID).split(",").map(x => x.trim()).filter(Boolean);
    for (const chat_id of ids) await tg(env, "sendMessage", {
      chat_id, text: orderText(order), parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "✅ Approve", callback_data: "ok:" + id }, { text: "❌ Reject", callback_data: "no:" + id }]] }
    });
  } catch (e) {
    await env.ORDERS.delete("order:" + id);
    await env.ORDERS.delete(utrKey);
    console.error("Telegram order alert failed:", e.message);
    return json({ ok: false, message: "Could not notify admin on Telegram. Please retry later." }, 502);
  }
  return json({ ok: true, orderId: id, status: "pending" }, 201);
}

async function orderStatus(url, env) {
  const id = url.searchParams.get("id") || url.pathname.split("/").pop();
  if (!/^FF-[A-Z0-9]+-[A-Z0-9]+$/.test(id)) return json({ ok: false, message: "Order not found." }, 404);
  const raw = await env.ORDERS.get("order:" + id);
  if (!raw) return json({ ok: false, message: "Order not found." }, 404);
  const o = JSON.parse(raw);
  return json({ ok: true, orderId: o.id, status: o.status });
}
async function sendMetaPurchase(env, order) {
  if (order.status !== "approved") return;
  if (order.adConsent !== true) return;
  if (!env.META_ACCESS_TOKEN) return;
  if (!order.metaUserData?.client_user_agent) return;

  try {
    const response = await fetch(
      "https://graph.facebook.com/v25.0/1048013508319554/events",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          access_token: env.META_ACCESS_TOKEN,
          data: [{
            event_name: "Purchase",
            event_time: Math.floor(Date.now() / 1000),
            event_id: order.id,
            action_source: "website",
            event_source_url: "https://topupvault.in/",
            user_data: order.metaUserData,
            custom_data: {
              currency: "INR",
              value: Number(order.amount)
            }
          }]
        }),
        signal: AbortSignal.timeout(5000)
      }
    );

    console.log("Meta Purchase status:", response.status);
  } catch {
    console.error("Meta Purchase request failed");
  }
}
async function webhook(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await webhookSecret(env)) {
    return json({ ok: false, message: "Unauthorized webhook." }, 403);
  }
  const update = await request.json().catch(() => ({}));
  const cb = update.callback_query;
  if (!cb) return json({ ok: true });
  const chatId = String(cb.message?.chat?.id || "");
  const admins = String(env.TELEGRAM_CHAT_ID || "").split(",").map(x => x.trim());
  if (!admins.includes(chatId) || cb.message?.chat?.type !== "private" || String(cb.from?.id || "") !== chatId) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Not authorised.", show_alert: true }).catch(() => {});
    return json({ ok: true });
  }
  const [action, id] = String(cb.data || "").split(":");
  if (!["ok", "no"].includes(action) || !/^FF-[A-Z0-9]+-[A-Z0-9]+$/.test(id || "")) return json({ ok: true });
  const key = "order:" + id, raw = await env.ORDERS.get(key);
  if (!raw) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Order not found.", show_alert: true }).catch(() => {});
    return json({ ok: true });
  }
  const o = JSON.parse(raw);
  if (o.status !== "pending") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Already " + o.status + "." }).catch(() => {});
    return json({ ok: true });
  }
  o.status = action === "ok" ? "approved" : "rejected";
  o.updatedAt = new Date().toISOString();
  o.reviewedBy = chatId;
  await env.ORDERS.put(key, JSON.stringify(o), { expirationTtl: 7776000 });
  if (o.status === "approved") {
    await sendMetaPurchase(env, o);
  }
  const statusLine = o.status === "approved" ? "✅ <b>APPROVED</b> — deliver the selected item now." : "❌ <b>REJECTED</b>.";
  await tg(env, "editMessageText", { chat_id: chatId, message_id: cb.message.message_id, text: orderText(o) + "\n\n" + statusLine, parse_mode: "HTML" }).catch(() => {});
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: o.status === "approved" ? "Approved ✅" : "Rejected ❌" }).catch(() => {});
  return json({ ok: true, orderId: id, status: o.status });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/pay-config" && request.method === "GET") {
        if (!(await allowRequest(request, env, "pay-config", 60, 600))) return json({ ok: false, message: "Too many requests. Please wait and retry." }, 429);
        return await payConfig(request, env);
      }
      if (url.pathname === "/api/player-info" && request.method === "GET") {
        if (!(await allowRequest(request, env, "player-info", 20, 600))) return json({ ok: false, message: "Too many lookup requests. Please wait and retry." }, 429);
        return await playerInfo(url);
      }
      if (url.pathname === "/api/order" && request.method === "POST") return await createOrder(request, env);
      if (url.pathname === "/api/order" && request.method === "GET") return await orderStatus(url, env);
      if (/^\/api\/order\/FF-[A-Z0-9]+-[A-Z0-9]+$/.test(url.pathname) && request.method === "GET") return await orderStatus(url, env);
      if (url.pathname === "/api/telegram-webhook/v2" && request.method === "POST") return await webhook(request, env);
      if (url.pathname.startsWith("/api/")) return json({ ok: false, message: "Not found." }, 404);
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error("TopupVault Worker error:", e?.message || e);
      return json({ ok: false, message: "Service temporarily unavailable. Please retry." }, 500);
    }
  }
};

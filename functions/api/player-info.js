// Cloudflare Pages Function: Free Fire profile lookup with provider fallback.
function profileFrom(data, uid, region) {
  const candidates = [data?.basicInfo, data?.data?.basicInfo, data?.player, data?.data?.player, data?.data, data].filter(Boolean);
  for (const info of candidates) {
    const accountId = String(info.accountId ?? info.accountID ?? info.uid ?? info.userId ?? "");
    if (accountId && accountId !== uid) continue;
    const nickname = info.nickname ?? info.name ?? info.username ?? info.player?.nickname;
    if (accountId !== uid || typeof nickname !== "string" || !nickname.trim()) continue;
    const level = Number(info.level ?? info.playerLevel);
    const name = nickname.trim().slice(0, 80);
    return { status: "VALID", uid, accountId, nickname: name, username: name, region: info.region ?? region, level: Number.isFinite(level) ? level : null, message: "UID verified." };
  }
  const code = String(data?.code ?? data?.errorCode ?? data?.status ?? "").toUpperCase();
  const message = String(data?.message ?? data?.error ?? "").toLowerCase();
  if (["RES_001", "NOT_FOUND", "INVALID_UID"].includes(code) || /not found|does not exist|invalid uid/.test(message)) {
    return { status: "INVALID", uid, message: "Provider confirmed the UID does not exist." };
  }
  throw new Error("Unexpected provider response");
}
async function requestProfile(endpoint, uid, region) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch(endpoint, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!response.ok) throw new Error("Provider HTTP " + response.status);
    return profileFrom(await response.json(), uid, region);
  } finally { clearTimeout(timer); }
}
export async function onRequestGet({ request }) {
  const url = new URL(request.url);
  const uid = url.searchParams.get("uid") || "";
  const region = (url.searchParams.get("region") || "ind").toLowerCase().slice(0, 12);
  if (!/^\d{8,12}$/.test(uid)) {
    return Response.json({ status: "INVALID", uid, message: "UID must contain 8–12 digits." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const providers = [
    "https://api2.nftoken.info/player-info?uid=" + encodeURIComponent(uid) + "&region=" + encodeURIComponent(region),
    "https://glob-info2.vercel.app/info?uid=" + encodeURIComponent(uid)
  ];
  for (const endpoint of providers) {
    try {
      const result = await requestProfile(endpoint, uid, region);
      if (result?.status === "VALID" || result?.status === "INVALID") {
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      }
    } catch { /* Provider unavailable: try the fallback. */ }
  }
  return Response.json({ status: "UNKNOWN", uid, nickname: null, username: null, message: "Player verification temporarily unavailable. Please retry." }, { headers: { "Cache-Control": "no-store" } });
}

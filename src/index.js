import { DurableObject } from "cloudflare:workers";

export class Room extends DurableObject {
  players() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === 1);
  }
  async fetch(request) {
    const others = this.players();
    if (others.length >= 2) return new Response("full", { status: 409 });
    const used = others.map((ws) => ws.deserializeAttachment().player);
    const player = used.includes(1) ? 2 : 1;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ player });
    server.send(JSON.stringify({ type: "join", player }));
    for (const ws of this.players()) {
      ws.send(JSON.stringify({ type: "count", count: others.length + 1 }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(sender, message) {
    for (const ws of this.players()) {
      if (ws !== sender) ws.send(message);
    }
  }
  webSocketClose(closed) {
    for (const ws of this.players()) {
      if (ws !== closed) ws.send(JSON.stringify({ type: "leave" }));
    }
  }
}

export class Save extends DurableObject {
  async load() {
    return (await this.ctx.storage.get("data")) ?? null;
  }
  async store(data, ttl) {
    await this.ctx.storage.put("data", data);
    if (ttl) await this.ctx.storage.setAlarm(Date.now() + ttl);
  }
  async take() {
    const data = await this.load();
    await this.ctx.storage.deleteAll();
    return data;
  }
  async remove() {
    await this.ctx.storage.deleteAll();
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const PURPOSE = "Googleログインは、複数の端末でのゲームデータの共有と、データの管理にのみ使います。";

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: CORS });
const box = (env, key) => env.SAVES.get(env.SAVES.idFromName(key));

function newCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => chars[b % 32]).join("");
}

async function sha(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

function page(body, cookie) {
  const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>ARSENIX</title><body style="font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px;line-height:1.8">${body}`,
    { headers }
  );
}

const PRIVACY = `<h1>ARSENIX プライバシーポリシー</h1>
<p><b>${PURPOSE}</b></p>
<p>Googleから受け取るのは利用者を区別するIDのみで、変換した値を保存します。メールアドレス、本名、写真は受け取らず、保存しません。</p>
<p>保存するのは、プレイヤー名、色、作った武器、編成などのゲームデータです。プレイヤー名は対戦相手に表示されるため、本名は使わないでください。</p>
<p>広告や分析には使わず、第三者に販売・提供しません。通信と保存にはCloudflare、認証にはGoogleを利用し、各社で接続情報(IPアドレスなど)が処理される場合があります。</p>
<p>ゲーム内の「DELETE CLOUD DATA」で、保存したデータを削除できます。お問い合わせはunityroomのこのゲームのページからお願いします(個人情報は書かないでください)。</p>`;

async function handleAuth(request, env, url) {
  const redirect = url.origin + "/auth/callback";
  const clear = "state=; Path=/auth; Max-Age=0; HttpOnly; Secure; SameSite=Lax";

  if (url.pathname === "/auth/check") {
    const id = env.GOOGLE_CLIENT_ID;
    return page(`<p>ID: [${id ?? "未登録"}]</p><p>長さ: ${id?.length ?? 0}</p>
<p>シークレット: ${env.GOOGLE_CLIENT_SECRET ? "登録あり" : "未登録"}</p>`);
  }
  if (url.pathname === "/auth/start") {
    return page(`<h1>ARSENIX ログイン</h1><p><b>${PURPOSE}</b></p>
<p>メールアドレス、本名、写真は受け取りません。<a href="/privacy">プライバシーポリシー</a></p>
<p><a href="/auth/go">同意してGoogleでログイン</a></p>`);
  }
  if (url.pathname === "/auth/go") {
    const state = newCode();
    const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    google.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirect,
      response_type: "code", scope: "openid", state, prompt: "select_account",
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: google.toString(),
        "Set-Cookie": `state=${state}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  }

  const state = url.searchParams.get("state");
  const cookie = request.headers.get("Cookie") ?? "";
  const code = url.searchParams.get("code");
  if (!state || !code || !cookie.includes("state=" + state)) {
    return page("<p>ログインできませんでした。最初からやり直してください。</p>", clear);
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirect, grant_type: "authorization_code",
    }),
  });
  if (!res.ok) return page("<p>ログインできませんでした。</p>", clear);
  const { id_token } = await res.json();
  const part = id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const info = JSON.parse(atob(part));
  const issuers = ["https://accounts.google.com", "accounts.google.com"];
  if (info.aud !== env.GOOGLE_CLIENT_ID || !issuers.includes(info.iss) || info.exp * 1000 < Date.now()) {
    return page("<p>ログインできませんでした。</p>", clear);
  }
  const uid = await sha(env.ID_SALT + ":" + info.sub);
  const once = newCode();
  await box(env, "login:" + (await sha(once))).store({ uid }, 5 * 60 * 1000);
  return page(`<h1>ログインコード</h1><p style="font-size:24px">${once.match(/.{4}/g).join("-")}</p>
<p>ゲームに入力してください(5分間、1回だけ有効)。</p>
<p><b>このコードは誰にも教えないでください。</b>自分で始めたログインでなければ、このページを閉じてください。</p>`, clear);
}

const str = (v, n) => String(v ?? "").slice(0, n);
const num = (v, min, max) => Math.min(max, Math.max(min, Math.trunc(Number(v) || 0)));
const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);

// 保存してよい項目だけを取り出す
function cleanAccount(d) {
  return {
    name: str(d?.name, 10),
    color: num(d?.color, 0, 3),
    active: num(d?.active, 0, 19),
    weapons: list(d?.weapons, 30).map((w) => {
      const out = { name: str(w?.name, 16), type: num(w?.type, 0, 1) };
      if (w?.id) out.id = str(w.id, 40);
      for (const k of ["atk", "spd", "step", "stun", "anti", "gauge"]) out[k] = num(w?.[k], 1, 30);
      return out;
    }),
    arsenals: list(d?.arsenals, 20).map((a) => ({
      name: str(a?.name, 16),
      slots: Array.from({ length: 8 }, (_, i) => str(a?.slots?.[i], 40)),
    })),
  };
}

async function handleAccount(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (request.method !== "POST") return reply({ error: "method" }, 405);
  const text = await request.text();
  if (text.length > 100000) return reply({ error: "too large" }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return reply({ error: "bad request" }, 400); }

  if (body?.action === "login") {
    const once = str(body.code, 40).toUpperCase().replace(/-/g, "").trim();
    const login = await box(env, "login:" + (await sha(once))).take();
    if (!login) return reply({ error: "code" }, 401);
    const user = box(env, "user:" + login.uid);
    const record = (await user.load()) ?? { gen: newCode(), data: null };
    await user.store(record);
    const token = newCode() + newCode();
    await box(env, "session:" + (await sha(token)))
      .store({ uid: login.uid, gen: record.gen }, 30 * 24 * 60 * 60 * 1000);
    return reply({ token });
  }

  const session = box(env, "session:" + (await sha(str(body?.token, 64))));
  const s = await session.load();
  const user = s && box(env, "user:" + s.uid);
  const record = user && (await user.load());
  if (!record || record.gen !== s.gen) return reply({ error: "login" }, 401);

  if (body.action === "save") {
    record.data = cleanAccount(body.data);
    await user.store(record);
  } else if (body.action === "delete") {
    await user.remove();
    await session.remove();
    return reply({ ok: true });
  } else if (body.action === "logout") {
    await session.remove();
    return reply({ ok: true });
  }
  return reply({ data: record.data });
}

async function handleSave(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (request.method !== "POST") return reply({ error: "method" }, 405);
  const body = await request.json().catch(() => null);
  if (!body) return reply({ error: "bad request" }, 400);
  const isNew = body.action === "new";
  const code = isNew ? newCode() : String(body.code ?? "");
  if (!/^[A-Z2-9]{16}$/.test(code)) return reply({ error: "not found" }, 404);
  const target = box(env, code);
  if (!isNew && !(await target.load())) return reply({ error: "not found" }, 404);
  if (isNew || body.action === "store") {
    await target.store({ name: str(body.data?.name, 10), color: num(body.data?.color, 0, 3) });
  }
  return reply({ code, data: await target.load() });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.headers.get("Upgrade") === "websocket") {
      const name = path.slice(1) || "main";
      return env.ROOMS.get(env.ROOMS.idFromName(name)).fetch(request);
    }
    if (path.startsWith("/auth/")) return handleAuth(request, env, url);
    if (path === "/account") return handleAccount(request, env);
    if (path === "/save") return handleSave(request, env);
    if (path === "/privacy") return page(PRIVACY);
    return new Response("ARSENIX account OK");
  },
};

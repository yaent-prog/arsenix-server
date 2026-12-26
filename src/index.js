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
  async store(data) {
    await this.ctx.storage.put("data", data);
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS });
}

function newCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => chars[b % 32]).join("");
}

// 保存してよい項目だけを取り出す
function clean(data) {
  return {
    name: String(data?.name ?? "Player").slice(0, 10),
    color: Math.min(3, Math.max(0, Math.trunc(Number(data?.color) || 0))),
  };
}

async function handleSave(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (request.method !== "POST") return reply({ error: "method" }, 405);
  const body = await request.json().catch(() => null);
  if (!body) return reply({ error: "bad request" }, 400);

  const isNew = body.action === "new";
  const code = isNew ? newCode() : String(body.code ?? "");
  if (!/^[A-Z2-9]{16}$/.test(code)) return reply({ error: "not found" }, 404);
  const box = env.SAVES.get(env.SAVES.idFromName(code));

  if (!isNew && !(await box.load())) return reply({ error: "not found" }, 404);
  if (isNew || body.action === "store") await box.store(clean(body.data));
  return reply({ code, data: await box.load() });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/save") return handleSave(request, env);
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("ARSENIX save OK");
    }
    const name = path.slice(1) || "main";
    return env.ROOMS.get(env.ROOMS.idFromName(name)).fetch(request);
  },
};

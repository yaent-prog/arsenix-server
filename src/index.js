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

  // 受け取った内容を相手に渡す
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

export default {
  async fetch(request, env) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("ARSENIX rooms OK");
    }
    const name = new URL(request.url).pathname.slice(1) || "main";
    return env.ROOMS.get(env.ROOMS.idFromName(name)).fetch(request);
  },
};

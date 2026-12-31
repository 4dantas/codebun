import { createConnection, createServer } from "node:net";
import { baseEnvironment, loopback } from "./commands.mjs";

function forwardProxyConnection(client, socketPath, connections) {
  const upstream = createConnection({ path: socketPath, allowHalfOpen: true });
  connections.add(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.once("close", () => {
    connections.delete(client);
    upstream.destroy();
  });
  upstream.once("close", () => client.end());
  client.pipe(upstream).pipe(client);
}

export async function startProxy(socketPath) {
  const connections = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) =>
    forwardProxyConnection(client, socketPath, connections),
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, resolve);
  });
  return {
    url: `http://${loopback}:${server.address().port}`,
    close() {
      server.close();
      for (const client of connections) client.destroy();
    },
  };
}

export function providerEnvironment(proxy) {
  const env = { ...baseEnvironment, OPENCODE_DISABLE_MODELS_FETCH: "1" };
  if (proxy) {
    env.HTTP_PROXY = env.http_proxy = proxy.url;
    env.HTTPS_PROXY = env.https_proxy = proxy.url;
    env.NO_PROXY = env.no_proxy = loopback;
  }
  return env;
}

export async function verifyRestrictedNetwork(socketPath) {
  if (!socketPath) throw new Error("Missing network gateway");
  const proxy = await startProxy(socketPath);
  try {
    await new Promise((resolve, reject) => {
      const client = createConnection({
        host: loopback,
        port: Number(new URL(proxy.url).port),
      });
      const timeoutMs = 5000;
      let response = "";
      client.setTimeout(timeoutMs, () =>
        client.destroy(new Error("Gateway timeout")),
      );
      client.on("error", reject);
      client.on("connect", () =>
        client.write("CONNECT probe.invalid:443 HTTP/1.1\r\n\r\n"),
      );
      client.on("data", (chunk) => {
        response += chunk.toString();
      });
      client.on("close", () => {
        if (response.startsWith("HTTP/1.1 403 ")) resolve();
        else reject(new Error("Gateway verification failed"));
      });
    });
  } finally {
    proxy.close();
  }
}

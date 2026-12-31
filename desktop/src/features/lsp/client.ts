type Handler = (params: any) => unknown | Promise<unknown>;

interface Pending {
  path?: string;
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class Rpc {
  private buffer = new Uint8Array(0);
  private nextRequestId = 1;
  private pending = new Map<number, Pending>();
  private handlers = new Map<string, Handler>();

  constructor(
    private write: (text: string) => void,
    private timeoutMs = 15_000,
  ) {}

  cancelQueries(path: string, method?: string) {
    for (const [requestId, pending] of this.pending) {
      if (pending.path !== path || (method && pending.method !== method)) continue;
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.notify("$/cancelRequest", { id: requestId });
    }
  }

  latest<T>(method: string, params: unknown, path: string) {
    this.cancelQueries(path, method);
    return this.request<T | null>(method, params, path);
  }

  request<T = unknown>(method: string, params?: unknown, path?: string): Promise<T> {
    const id = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (this.pending.delete(id))
            reject(new Error(`${method}: no answer in ${this.timeoutMs} ms`));
        },
        this.timeoutMs || 2 ** 31 - 1,
      );
      this.pending.set(id, { resolve, reject, timer, path, method });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  on(method: string, handler: Handler) {
    this.handlers.set(method, handler);
  }

  fail(reason: string) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.pending.clear();
  }

  feed(chunk: Uint8Array) {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    for (;;) {
      const headerLength = findHeaderEnd(this.buffer);
      if (headerLength < 0) return;
      const header = decoder.decode(this.buffer.subarray(0, headerLength));
      const bodyStart = headerLength + 4;
      const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length)) {
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }
      if (this.buffer.length < bodyStart + length) return;
      const body = decoder.decode(
        this.buffer.subarray(bodyStart, bodyStart + length),
      );
      this.buffer = this.buffer.subarray(bodyStart + length);
      try {
        this.dispatch(JSON.parse(body));
      } catch {}
    }
  }

  private send(message: object) {
    const body = JSON.stringify(message);
    this.write(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`);
  }

  private dispatch(message: any) {
    if (!message || typeof message !== "object") return;
    const { id, method } = message;
    if (method === undefined && id !== undefined) return this.settle(message);
    if (typeof method !== "string") return;
    this.answer(message);
  }

  private settle({ id, error, result }: any) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(new Error(error.message ?? "request failed"));
    else pending.resolve(result);
  }

  private refuse(id: unknown, code: number, text: string) {
    if (id === undefined) return;
    this.send({ jsonrpc: "2.0", id, error: { code, message: text } });
  }

  private answer({ id, method, params }: any) {
    const handler = this.handlers.get(method);
    if (!handler) return this.refuse(id, -32601, `Method not found: ${method}`);
    let result: unknown;
    try {
      result = handler(params);
    } catch (error) {
      return this.refuse(id, -32603, errorText(error));
    }
    if (id === undefined) return void Promise.resolve(result).catch(() => {});
    Promise.resolve(result).then(
      (reply) => this.send({ jsonrpc: "2.0", id, result: reply ?? null }),
      (error: unknown) => this.refuse(id, -32603, errorText(error)),
    );
  }
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function findHeaderEnd(bytes: Uint8Array) {
  for (let at = 0; at + 3 < bytes.length; at++)
    if (
      bytes[at] === 13 &&
      bytes[at + 1] === 10 &&
      bytes[at + 2] === 13 &&
      bytes[at + 3] === 10
    )
      return at;
  return -1;
}

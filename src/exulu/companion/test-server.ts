/**
 * Test-only drop-in for supertest's `request`.
 *
 * `supertest(app)` listens on port 0 on the unspecified address (`::`) and
 * then connects to 127.0.0.1. On macOS a `::` listener can be handed a port
 * that an unrelated IPv4 listener already holds (another process on the
 * machine; the kernel does not treat the two families as one namespace), and
 * the request lands there: a fresh two-route express app "answers" 404.
 *
 * Here every request gets its own server bound explicitly to 127.0.0.1, the
 * family the request uses, so the kernel only hands out ports that are free
 * for it. Binding with a host is asynchronous (`address()` is null until
 * "listening"), and supertest needs the address when the request object is
 * built, so the chain is recorded and replayed once the server is up.
 */
import http from "http";
import type { AddressInfo } from "net";
import supertest from "supertest";

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;
type Method = (typeof METHODS)[number];
type Call = { name: string; args: unknown[] };

async function listen(app: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function lazyRequest(app: http.RequestListener, method: Method, path: string) {
  const calls: Call[] = [];
  const run = async () => {
    const { url, close } = await listen(app);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let req: any = supertest(url)[method](path);
      for (const c of calls) req = req[c.name](...c.args);
      return await req;
    } finally {
      await close();
    }
  };
  let started: Promise<unknown> | undefined;
  const proxy: unknown = new Proxy(
    {},
    {
      get(_t, name: string) {
        if (name === "then") {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
            started ??= run();
            return started.then(res, rej);
          };
        }
        if (name === "catch" || name === "finally") {
          return (...a: unknown[]) => {
            started ??= run();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return (started as any)[name](...a);
          };
        }
        return (...args: unknown[]) => {
          calls.push({ name, args });
          return proxy;
        };
      },
    },
  );
  return proxy;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function request(app: any): supertest.Agent {
  return new Proxy(
    {},
    {
      get(_t, method: string) {
        if (!(METHODS as readonly string[]).includes(method)) {
          throw new Error(`test-server: unsupported method "${method}"`);
        }
        return (path: string) => lazyRequest(app, method as Method, path);
      },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any;
}

export default request;

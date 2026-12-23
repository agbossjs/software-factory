import { once } from "node:events";
import { createModelProxy, type ModelProxySettings } from "./model-proxy.js";

/** A model proxy running in the factory's own process for one run. */
export interface LocalModelProxy {
  /** The TCP port on 127.0.0.1, when it listens on one. */
  readonly port: number | undefined;
  /** Stops it and drops every connection (idempotent). */
  readonly close: () => Promise<void>;
}

/**
 * Starts the model proxy in this process, on a Unix socket (`{ socketPath }`, inside the run's
 * private directory) or on a free port of 127.0.0.1 (`{ port: 0 }`). The credential stays in this
 * process: the sandbox gets the run's token and a way to reach the proxy, nothing else.
 */
export async function startLocalModelProxy(
  settings: ModelProxySettings,
  listen: { readonly socketPath: string } | { readonly port: 0 },
): Promise<LocalModelProxy> {
  const server = createModelProxy(settings);
  if ("socketPath" in listen) server.listen(listen.socketPath);
  else server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  let closed: Promise<void> | undefined;
  return {
    port: typeof address === "object" && address !== null ? address.port : undefined,
    close: () =>
      (closed ??= new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      })),
  };
}

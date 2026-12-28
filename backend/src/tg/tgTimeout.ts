import type { TelegramClient } from "telegram";

export const TG_CONNECT_TIMEOUT_MS = 30_000;
export const TG_RPC_TIMEOUT_MS = 30_000;
export const TG_MEDIA_DOWNLOAD_TIMEOUT_MS = 15_000;
export const TG_DESTROY_TIMEOUT_MS = 5_000;
export const TG_TCP_KEEPALIVE_MS = 15_000;

/**
 * Enables OS-level TCP keepalive on GramJS's underlying Node socket so dead
 * half-open connections (e.g. during ISP packet drops) are detected rather than
 * staying silently ESTAB forever.
 */
export function enableSocketKeepAlive(
  client: TelegramClient,
  initialDelayMs = TG_TCP_KEEPALIVE_MS,
): void {
  try {
    const rawSocket = (client as any)?._sender?._connection?.socket?.client;
    if (rawSocket && typeof rawSocket.setKeepAlive === "function") {
      rawSocket.setKeepAlive(true, initialDelayMs);
    }
  } catch {
    /* best effort */
  }
}

/**
 * Tears down a GramJS TelegramClient cleanly within a bounded time.
 *
 * Works around GramJS's Map bug in TelegramBaseClient.disconnect(), which calls
 * `Object.values(this._exportedSenderPromises)` and
 * `Object.values(this._exportedSenderReleaseTimeouts)` on ES Maps (always `[]`),
 * leaving exported media-download sockets and release timers leaked forever.
 */
export async function safeDestroyClient(
  client: TelegramClient,
  timeoutMs = TG_DESTROY_TIMEOUT_MS,
): Promise<void> {
  const anyClient = client as any;

  // 1. Clear exported sender release timers (Map in GramJS 2.26.x)
  try {
    const timers = anyClient?._exportedSenderReleaseTimeouts;
    if (timers instanceof Map) {
      for (const handle of timers.values()) {
        if (handle) clearTimeout(handle);
      }
      timers.clear();
    }
  } catch {
    /* ignore */
  }

  // 2. Disconnect any exported senders without blocking on stuck connect promises
  const exportedDisconnects: Promise<unknown>[] = [];
  try {
    const senders = anyClient?._exportedSenderPromises;
    if (senders instanceof Map) {
      for (const promise of senders.values()) {
        if (promise && typeof promise.then === "function") {
          exportedDisconnects.push(
            promise
              .then((sender: any) => {
                try {
                  sender?._connection?.socket?.close?.();
                } catch {
                  /* ignore */
                }
                return sender?.disconnect?.();
              })
              .catch(() => {}),
          );
        }
      }
      senders.clear();
    }
  } catch {
    /* ignore */
  }

  // 3. Force-close the main TCP socket if a connect/RPC is wedged so destroy() unblocks
  try {
    const closeMain = anyClient?._sender?._connection?.socket?.close?.();
    if (closeMain && typeof closeMain.catch === "function") {
      closeMain.catch(() => {});
    }
  } catch {
    /* ignore */
  }

  const destroyPromise = Promise.allSettled([
    Promise.resolve()
      .then(() => client.destroy())
      .catch(() => {}),
    ...exportedDisconnects,
  ]);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      destroyPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs a single GramJS/Telegram operation with both an explicit timeout and
 * AbortSignal cancellation, optionally bounded by an outer job deadline.
 */
export async function runTgCall<T>(
  work: () => Promise<T>,
  label: string,
  signal?: AbortSignal,
  timeoutMs = TG_RPC_TIMEOUT_MS,
  deadline = Infinity,
): Promise<T> {
  if (signal?.aborted) throw new Error("Job cancelled");

  let effectiveMs = timeoutMs;
  let hitDeadline = false;
  if (Number.isFinite(deadline)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Workflow time limit reached");
    if (remaining <= timeoutMs) {
      effectiveMs = Math.max(1, remaining);
      hitDeadline = true;
    }
  }

  // Prevent unhandled rejections if the inner call rejects after we time out or abort.
  const workPromise = Promise.resolve().then(work);
  workPromise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          hitDeadline
            ? "Workflow time limit reached"
            : `Telegram ${label} timed out after ${effectiveMs}ms`,
        ),
      );
    }, effectiveMs);
    onAbort = () => reject(new Error("Job cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([workPromise, stopped]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Connects a GramJS TelegramClient with timeout + AbortSignal support.
 * On timeout or cancellation, immediately tears down the half-open socket so
 * the abandoned connect cannot leak file descriptors or hang the process.
 */
export async function connectClientWithTimeout(
  client: TelegramClient,
  signal?: AbortSignal,
  timeoutMs = TG_CONNECT_TIMEOUT_MS,
  deadline = Infinity,
): Promise<void> {
  try {
    await runTgCall(
      () => client.connect(),
      "connection",
      signal,
      timeoutMs,
      deadline,
    );
    enableSocketKeepAlive(client);
  } catch (err) {
    void safeDestroyClient(client);
    throw err;
  }
}

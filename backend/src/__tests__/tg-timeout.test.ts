import { describe, it, expect, vi, afterEach } from "vitest";
import {
  connectClientWithTimeout,
  runTgCall,
  safeDestroyClient,
} from "../tg/tgTimeout";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("tgTimeout helpers", () => {
  it("enables TCP keepalive when connectClientWithTimeout succeeds", async () => {
    const setKeepAlive = vi.fn();
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn().mockResolvedValue(undefined),
      _sender: {
        _connection: {
          socket: {
            client: { setKeepAlive },
            close: vi.fn(),
          },
        },
      },
    } as any;

    await connectClientWithTimeout(client, undefined, 5000);
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(setKeepAlive).toHaveBeenCalledWith(true, 15_000);
  });

  it("times out a hanging connect() and destroys the client", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const destroy = vi.fn().mockResolvedValue(undefined);
    const client = {
      connect: vi.fn(() => new Promise(() => {})),
      destroy,
      _sender: { _connection: { socket: { close } } },
    } as any;

    const p = connectClientWithTimeout(client, undefined, 1000);
    const expectation = expect(p).rejects.toThrow("Telegram connection timed out after 1000ms");
    await vi.advanceTimersByTimeAsync(1000);
    await expectation;
    expect(close).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("aborts a hanging connect() immediately on AbortSignal", async () => {
    const ctrl = new AbortController();
    const close = vi.fn();
    const destroy = vi.fn().mockResolvedValue(undefined);
    const client = {
      connect: vi.fn(() => new Promise(() => {})),
      destroy,
      _sender: { _connection: { socket: { close } } },
    } as any;

    const p = connectClientWithTimeout(client, ctrl.signal, 30_000);
    ctrl.abort();
    await expect(p).rejects.toThrow("Job cancelled");
    expect(close).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("bounds runTgCall by both per-RPC timeout and outer deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T06:00:00Z"));

    const rpcTimeout = runTgCall(() => new Promise(() => {}), "sendMessage", undefined, 500);
    const rpcExp = expect(rpcTimeout).rejects.toThrow("Telegram sendMessage timed out after 500ms");
    await vi.advanceTimersByTimeAsync(500);
    await rpcExp;

    const deadlineTimeout = runTgCall(
      () => new Promise(() => {}),
      "sendMessage",
      undefined,
      30_000,
      Date.now() + 200,
    );
    const deadlineExp = expect(deadlineTimeout).rejects.toThrow("Workflow time limit reached");
    await vi.advanceTimersByTimeAsync(200);
    await deadlineExp;
  });

  it("clears GramJS Map-based exported sender timers and sockets in safeDestroyClient", async () => {
    vi.useFakeTimers();
    const timerFired = vi.fn();
    const releaseTimer = setTimeout(timerFired, 30_000);
    const exportedClose = vi.fn();
    const exportedDisconnect = vi.fn().mockResolvedValue(undefined);
    const mainClose = vi.fn();

    const client = {
      _exportedSenderReleaseTimeouts: new Map([[4, releaseTimer]]),
      _exportedSenderPromises: new Map([
        [
          4,
          Promise.resolve({
            _connection: { socket: { close: exportedClose } },
            disconnect: exportedDisconnect,
          }),
        ],
      ]),
      _sender: { _connection: { socket: { close: mainClose } } },
      // Simulate a wedged client.destroy() that never resolves
      destroy: vi.fn(() => new Promise(() => {})),
    } as any;

    const p = safeDestroyClient(client, 500);
    await vi.advanceTimersByTimeAsync(500);
    await p;

    expect(mainClose).toHaveBeenCalledTimes(1);
    expect(exportedClose).toHaveBeenCalledTimes(1);
    expect(exportedDisconnect).toHaveBeenCalledTimes(1);
    expect(client._exportedSenderReleaseTimeouts.size).toBe(0);
    expect(client._exportedSenderPromises.size).toBe(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(timerFired).not.toHaveBeenCalled();
  });
});

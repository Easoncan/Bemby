const {
  mockConnect,
  mockInvoke,
  mockDestroy,
  mockSwitchDC,
  mockGetMe,
  mockAddEventHandler,
  mockSave,
  mockComputeCheck,
  MockTelegramClient,
} = vi.hoisted(() => {
  const mockConnect = vi.fn().mockResolvedValue(undefined);
  const mockInvoke = vi.fn();
  const mockDestroy = vi.fn().mockResolvedValue(undefined);
  const mockSwitchDC = vi.fn().mockResolvedValue(undefined);
  const mockGetMe = vi.fn();
  const mockAddEventHandler = vi.fn();
  const mockSave = vi.fn().mockReturnValue("saved-qr-session");
  const mockComputeCheck = vi.fn().mockResolvedValue({ srpId: 1 });
  const MockTelegramClient = vi.fn().mockImplementation(() => ({
    connect: mockConnect,
    invoke: mockInvoke,
    destroy: mockDestroy,
    _switchDC: mockSwitchDC,
    getMe: mockGetMe,
    addEventHandler: mockAddEventHandler,
    session: { save: mockSave },
  }));
  return {
    mockConnect,
    mockInvoke,
    mockDestroy,
    mockSwitchDC,
    mockGetMe,
    mockAddEventHandler,
    mockSave,
    mockComputeCheck,
    MockTelegramClient,
  };
});

vi.mock("telegram", () => {
  class ExportLoginToken {
    constructor(public args: unknown) {}
  }
  class ImportLoginToken {
    constructor(public args: unknown) {}
  }
  class CheckPassword {
    constructor(public args: unknown) {}
  }
  class GetPassword {}
  return {
    TelegramClient: MockTelegramClient,
    Api: {
      auth: {
        ExportLoginToken,
        ImportLoginToken,
        CheckPassword,
      },
      account: {
        GetPassword,
      },
    },
    Logger: vi.fn().mockReturnValue({}),
  };
});

vi.mock("telegram/sessions", () => ({
  StringSession: vi.fn().mockReturnValue({}),
}));

vi.mock("telegram/Password", () => ({
  computeCheck: mockComputeCheck,
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  startQrLogin,
  pollQrLogin,
  submitQrPassword,
  cancelQrLogin,
  consumeQrLogin,
  sweepPendingAuth,
} from "../auth/tgAuth";

beforeEach(() => {
  vi.clearAllMocks();
  sweepPendingAuth(Date.now() + 60 * 60_000);
  mockDestroy.mockClear();
});

describe("QR code login", () => {
  it("exports a login token formatted as tg://login?token=<base64url>", async () => {
    const expires = Math.floor(Date.now() / 1000) + 30;
    const rawToken = Buffer.from([0xfb, 0xff, 0x01, 0x02]);
    mockInvoke.mockResolvedValueOnce({
      className: "auth.LoginToken",
      token: rawToken,
      expires,
    });

    const started = await startQrLogin({ apiId: 123, apiHash: "hash" });
    expect(started.qrId).toBeTruthy();
    expect(started.qrUrl).toBe(
      `tg://login?token=${rawToken.toString("base64url")}`,
    );
    expect(started.expiresAt).toBe(expires * 1000);

    await cancelQrLogin(started.qrId);
    expect(mockDestroy).toHaveBeenCalledTimes(1);
  });

  it("completes login when UpdateLoginToken arrives", async () => {
    const expires = Math.floor(Date.now() / 1000) + 30;
    mockInvoke
      .mockResolvedValueOnce({
        className: "auth.LoginToken",
        token: Buffer.from("tok1"),
        expires,
      })
      .mockResolvedValueOnce({
        className: "auth.LoginTokenSuccess",
        authorization: {
          user: {
            firstName: "Alice",
            lastName: "Wu",
            username: "alice",
            phone: "8613800138000",
          },
        },
      });

    const started = await startQrLogin({ apiId: 123, apiHash: "hash" });
    const handler = mockAddEventHandler.mock.calls[0][0] as (u: unknown) => void;
    handler({ className: "UpdateLoginToken" });

    const polled = await pollQrLogin(started.qrId);
    expect(polled).toEqual({
      status: "authorized",
      session: "saved-qr-session",
      user: {
        firstName: "Alice",
        lastName: "Wu",
        username: "alice",
        phone: "8613800138000",
      },
    });
    expect(mockDestroy).toHaveBeenCalledTimes(1);
    consumeQrLogin(started.qrId);
  });

  it("handles cross-DC LoginTokenMigrateTo via _switchDC and ImportLoginToken", async () => {
    const expires = Math.floor(Date.now() / 1000) + 30;
    const migratedToken = Buffer.from("migrated-token");
    mockInvoke
      .mockResolvedValueOnce({
        className: "auth.LoginToken",
        token: Buffer.from("tok1"),
        expires,
      })
      .mockResolvedValueOnce({
        className: "auth.LoginTokenMigrateTo",
        dcId: 5,
        token: migratedToken,
      })
      .mockResolvedValueOnce({
        className: "auth.LoginTokenSuccess",
        authorization: {
          user: { firstName: "Bob", phone: "8613900139000" },
        },
      });

    const started = await startQrLogin({ apiId: 123, apiHash: "hash" });
    const polled = await pollQrLogin(started.qrId, true);

    expect(mockSwitchDC).toHaveBeenCalledWith(5);
    expect(mockInvoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: { token: migratedToken } }),
    );
    expect(polled).toEqual({
      status: "authorized",
      session: "saved-qr-session",
      user: {
        firstName: "Bob",
        lastName: undefined,
        username: undefined,
        phone: "8613900139000",
      },
    });
    consumeQrLogin(started.qrId);
  });

  it("transitions to 2fa on SESSION_PASSWORD_NEEDED and finishes on submitQrPassword", async () => {
    const expires = Math.floor(Date.now() / 1000) + 30;
    mockInvoke
      .mockResolvedValueOnce({
        className: "auth.LoginToken",
        token: Buffer.from("tok1"),
        expires,
      })
      .mockRejectedValueOnce({ errorMessage: "SESSION_PASSWORD_NEEDED" })
      .mockResolvedValueOnce({ hint: "pet name" }) // GetPassword for hint
      .mockResolvedValueOnce({ hint: "pet name" }) // GetPassword during submitQrPassword
      .mockResolvedValueOnce({
        user: { firstName: "Carol", username: "carol", phone: "8613700137000" },
      });

    const started = await startQrLogin({ apiId: 123, apiHash: "hash" });
    const polled = await pollQrLogin(started.qrId, true);
    expect(polled).toEqual({ status: "2fa", hint: "pet name" });
    expect(mockDestroy).not.toHaveBeenCalled();

    const finished = await submitQrPassword(started.qrId, "secret-pass");
    expect(mockComputeCheck).toHaveBeenCalledTimes(1);
    expect(finished).toEqual({
      session: "saved-qr-session",
      user: {
        firstName: "Carol",
        lastName: undefined,
        username: "carol",
        phone: "8613700137000",
      },
    });
    expect(mockDestroy).toHaveBeenCalledTimes(1);
    consumeQrLogin(started.qrId);
  });

  it("refreshes the QR token automatically when near expiry", async () => {
    const nearExpiry = Math.floor(Date.now() / 1000) + 2;
    const freshExpiry = Math.floor(Date.now() / 1000) + 30;
    mockInvoke
      .mockResolvedValueOnce({
        className: "auth.LoginToken",
        token: Buffer.from("old"),
        expires: nearExpiry,
      })
      .mockResolvedValueOnce({
        className: "auth.LoginToken",
        token: Buffer.from("new"),
        expires: freshExpiry,
      });

    const started = await startQrLogin({ apiId: 123, apiHash: "hash" });
    const polled = await pollQrLogin(started.qrId);
    expect(polled).toEqual({
      status: "pending",
      qrUrl: `tg://login?token=${Buffer.from("new").toString("base64url")}`,
      expiresAt: freshExpiry * 1000,
    });
    await cancelQrLogin(started.qrId);
  });
});

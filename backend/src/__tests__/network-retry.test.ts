let testDb!: InstanceType<typeof Database>;

vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
  getDefaultTimezone: () => "Asia/Shanghai",
  FALLBACK_TIMEZONE: "Asia/Shanghai",
  getDefaultTgApiCredentials: () => null,
}));
vi.mock("../jobs/runner", () => ({
  runJob: vi.fn(),
}));
vi.mock("../jobs/cancellation", () => ({
  registerJob: vi.fn().mockReturnValue(new AbortController().signal),
  unregisterJob: vi.fn(),
  registerLiveDetail: vi.fn(),
  clearLiveDetail: vi.fn(),
}));
vi.mock("../jobs/notify", () => ({
  getNotifyConfig: vi.fn().mockReturnValue({ events: [], username: null }),
  notifyJobEvent: vi.fn(),
  sendTgNotify: vi.fn(),
  buildSuccessMessage: vi.fn(),
  buildFailureMessage: vi.fn(),
}));

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { isNetworkFailure } from "../jobs/networkErrors";
import { pickNetworkRetryRun } from "../scheduler-utils";
import {
  clearNetworkRetryOnManualSuccess,
  executeJob,
  getSchedulerStatus,
  refreshScheduler,
} from "../scheduler";
import { runJob } from "../jobs/runner";
import type { Job } from "../types";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tg_accounts (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL DEFAULT '',
    phone_number  TEXT    NOT NULL DEFAULT '',
    api_id        INTEGER NOT NULL DEFAULT 0,
    api_hash      TEXT    NOT NULL DEFAULT '',
    session_string TEXT,
    auth_status   TEXT    NOT NULL DEFAULT 'unauthenticated',
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    disabled      INTEGER NOT NULL DEFAULT 0,
    proxy_id      TEXT,
    app_client_id TEXT
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    name                  TEXT    NOT NULL DEFAULT 'Job',
    account_id            INTEGER REFERENCES tg_accounts(id) ON DELETE SET NULL,
    job_type              TEXT    NOT NULL DEFAULT 'embywatch',
    bot_username          TEXT    NOT NULL DEFAULT '',
    schedule_window_start INTEGER NOT NULL DEFAULT 900,
    schedule_window_end   INTEGER NOT NULL DEFAULT 1630,
    timezone              TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
    reply_timeout_ms      INTEGER NOT NULL DEFAULT 40000,
    retry_max             INTEGER NOT NULL DEFAULT 5,
    enabled               INTEGER NOT NULL DEFAULT 1,
    created_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
    config                TEXT,
    start_command         TEXT    NOT NULL DEFAULT '/start',
    checkin_button        TEXT    NOT NULL DEFAULT '签到',
    template_id           INTEGER,
    run_every_days        INTEGER NOT NULL DEFAULT 1,
    run_every_days_max    INTEGER,
    retired               TEXT,
    last_success_at       TEXT
  );
  CREATE TABLE IF NOT EXISTS job_logs (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    ran_at  TEXT    NOT NULL,
    status  TEXT    NOT NULL,
    message TEXT,
    detail  TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

function insertJob(name = "Daily job"): Job {
  const { lastInsertRowid } = testDb
    .prepare(
      `INSERT INTO jobs (name, job_type, account_id, timezone, schedule_window_start, schedule_window_end)
       VALUES (?, 'embywatch', NULL, 'Asia/Shanghai', 900, 1630)`,
    )
    .run(name);
  return {
    id: Number(lastInsertRowid),
    name,
    accountId: null,
    jobType: "embywatch",
    botUsername: "",
    scheduleWindowStart: 900,
    scheduleWindowEnd: 1630,
    timezone: "Asia/Shanghai",
    replyTimeoutMs: 40_000,
    retryMax: 1,
    enabled: true,
    createdAt: new Date().toISOString(),
    config: null,
    startCommand: "/start",
    checkinButton: "签到",
    runEveryDays: 1,
  };
}

describe("isNetworkFailure", () => {
  it("detects underlying transport, socket, and timeout errors", () => {
    const connReset = Object.assign(new Error("read error"), { code: "ECONNRESET" });
    const fetchCause = Object.assign(new Error("fetch failed"), {
      cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });

    expect(isNetworkFailure(connReset)).toBe(true);
    expect(isNetworkFailure(fetchCause)).toBe(true);
    expect(isNetworkFailure(new Error("Telegram connection timed out after 30000ms"))).toBe(true);
    expect(isNetworkFailure(new Error("Telegram sendMessage timed out after 30000ms"))).toBe(true);
    expect(isNetworkFailure(new Error("NetSocket was closed"))).toBe(true);
    expect(isNetworkFailure(new Error("Maximum reconnection retries reached. Aborting!"))).toBe(true);
    expect(isNetworkFailure(new Error("The operation was aborted due to timeout"))).toBe(true);
    expect(isNetworkFailure(new Error("Job execution timed out after 960s"))).toBe(true);
    expect(isNetworkFailure(new Error("Workflow time limit reached"))).toBe(true);
    expect(
      isNetworkFailure(
        new Error(
          "the app page never rendered (navigation: page.goto: Target page, context or browser has been closed)",
        ),
      ),
    ).toBe(true);
    expect(isNetworkFailure(new Error("page.goto: net::ERR_CONNECTION_RESET"))).toBe(true);
  });

  it("rejects business logic, auth, config, and cancellation failures", () => {
    expect(isNetworkFailure(new Error("Job cancelled"))).toBe(false);
    expect(isNetworkFailure(new Error("Cancelled"))).toBe(false);
    expect(
      isNetworkFailure(new Error('Expected success indicator "获得简介推广奖励" not found in response')),
    ).toBe(false);
    expect(isNetworkFailure(new Error('Reply indicates failure: "已经签到" detected'))).toBe(false);
    expect(isNetworkFailure(new Error("AUTH_KEY_DUPLICATED"))).toBe(false);
    expect(isNetworkFailure(new Error("FLOOD_WAIT_30"))).toBe(false);
    expect(isNetworkFailure(new Error('Button "签到" not found after 1 attempt(s)'))).toBe(false);
    expect(isNetworkFailure(new Error("AI API error 404: model_not_found"))).toBe(false);
    expect(isNetworkFailure(new Error("Account has no session -- authenticate first"))).toBe(false);
  });
});

describe("pickNetworkRetryRun", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries hourly at +60m, continuing past the job's normal window end", () => {
    // 14:00:25+08:00 -> 15:00:00+08:00
    vi.setSystemTime(new Date("2026-12-28T14:00:25+08:00"));
    const r1 = pickNetworkRetryRun("Asia/Shanghai");
    expect(r1?.phase).toBe("hourly");
    expect(r1?.nextRun.toFormat("yyyy-MM-dd HH:mm")).toBe("2026-12-28 15:00");

    // 16:00:10+08:00 -> 17:00:00+08:00 (past 16:30 window end, still hourly!)
    vi.setSystemTime(new Date("2026-12-28T16:00:10+08:00"));
    const r2 = pickNetworkRetryRun("Asia/Shanghai");
    expect(r2?.phase).toBe("hourly");
    expect(r2?.nextRun.toFormat("yyyy-MM-dd HH:mm")).toBe("2026-12-28 17:00");
  });

  it("switches to minute-spaced tail retries when +1h would cross midnight", () => {
    // 23:05+08:00 -> +1h would be 00:05 next day, so switch to +5m tail retries
    vi.setSystemTime(new Date("2026-12-28T23:05:10+08:00"));

    const t1 = pickNetworkRetryRun("Asia/Shanghai", { tailAttemptsUsed: 0 });
    expect(t1?.phase).toBe("tail");
    expect(t1?.nextRun.toFormat("yyyy-MM-dd HH:mm")).toBe("2026-12-28 23:10");

    const t3 = pickNetworkRetryRun("Asia/Shanghai", { tailAttemptsUsed: 2 });
    expect(t3?.phase).toBe("tail");
    expect(t3?.nextRun.toFormat("yyyy-MM-dd HH:mm")).toBe("2026-12-28 23:10");

    // Exhausted max tail attempts (default 3) -> null
    const done = pickNetworkRetryRun("Asia/Shanghai", { tailAttemptsUsed: 3 });
    expect(done).toBeNull();
  });

  it("staggers colliding retry slots sequentially a few minutes apart", () => {
    vi.setSystemTime(new Date("2026-12-28T23:10:00+08:00"));
    const occupied = [
      new Date("2026-12-28T23:15:00+08:00").getTime(),
      new Date("2026-12-28T23:18:00+08:00").getTime(),
    ];

    const pick = pickNetworkRetryRun("Asia/Shanghai", {
      occupied,
      gapMinutes: 3,
      tailAttemptsUsed: 0,
    });
    expect(pick?.phase).toBe("tail");
    expect(pick?.nextRun.toFormat("yyyy-MM-dd HH:mm")).toBe("2026-12-28 23:21");
  });
});

describe("scheduler network-failure retry integration", () => {
  beforeAll(() => {
    testDb = new Database(":memory:");
    testDb.pragma("foreign_keys = ON");
    testDb.exec(SCHEMA);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T14:00:00+08:00"));
    vi.mocked(runJob).mockReset();
    testDb.exec("DELETE FROM job_logs; DELETE FROM jobs; DELETE FROM settings;");
    refreshScheduler();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("retries hourly past window end on network failures, then returns to normal schedule on success", async () => {
    const job = insertJob("酒馆AI签到 - 2号");
    vi.mocked(runJob).mockRejectedValueOnce(
      new Error("Telegram connection timed out after 30000ms"),
    );

    // 14:00 fails -> retry scheduled for 15:00
    await executeJob(job, null);
    let next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    expect(new Date(next).toISOString()).toBe(new Date("2026-12-28T15:00:00+08:00").toISOString());

    // 16:00 fails -> retry scheduled for 17:00 (past 16:30 window end!)
    vi.setSystemTime(new Date("2026-12-28T16:00:00+08:00"));
    vi.mocked(runJob).mockRejectedValueOnce(new Error("NetSocket was closed"));
    await executeJob(job, null);
    next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    expect(new Date(next).toISOString()).toBe(new Date("2026-12-28T17:00:00+08:00").toISOString());

    // 17:00 succeeds -> rolls over to tomorrow's window (09:00-16:30)
    vi.setSystemTime(new Date("2026-12-28T17:00:00+08:00"));
    vi.mocked(runJob).mockResolvedValueOnce(undefined);
    await executeJob(job, null);
    next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    expect(new Date(next).getTime()).toBeGreaterThanOrEqual(
      new Date("2026-12-29T09:00:00+08:00").getTime(),
    );
  });

  it("does not schedule hourly retry for non-network business failures", async () => {
    const job = insertJob("酒馆AI签到 - 2号");
    vi.mocked(runJob).mockRejectedValueOnce(
      new Error('Expected success indicator "获得简介推广奖励" not found in response'),
    );

    await executeJob(job, null);
    const next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    // Scheduled for tomorrow, NOT 15:00 today
    expect(new Date(next).getTime()).toBeGreaterThanOrEqual(
      new Date("2026-12-29T09:00:00+08:00").getTime(),
    );
  });

  it("clears pending network retry when a manual run succeeds", async () => {
    const job = insertJob("micu签到");
    vi.mocked(runJob).mockRejectedValueOnce(new Error("fetch failed"));

    await executeJob(job, null);
    let next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    expect(new Date(next).toISOString()).toBe(new Date("2026-12-28T15:00:00+08:00").toISOString());

    // Manual run succeeds -> clears the 15:00 retry and moves to tomorrow
    clearNetworkRetryOnManualSuccess(job.id);
    next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    expect(new Date(next).getTime()).toBeGreaterThanOrEqual(
      new Date("2026-12-29T09:00:00+08:00").getTime(),
    );
  });

  it("aborts a wedged job via watchdog timeout and schedules an hourly network retry", async () => {
    const job = insertJob("卡死任务");
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(runJob).mockImplementationOnce((_j, _a, _d, sig) => {
      capturedSignal = sig;
      return new Promise(() => {}); // hangs forever
    });

    const p = executeJob(job, null);
    // embywatch default watchdog is (300 + 300)s = 600s
    await vi.advanceTimersByTimeAsync(600_000);
    await p;

    expect(capturedSignal?.aborted).toBe(true);
    const log = testDb
      .prepare("SELECT status, message FROM job_logs WHERE job_id = ?")
      .get(job.id) as { status: string; message: string };
    expect(log.status).toBe("failed");
    expect(log.message).toContain("Job execution timed out");

    // 14:10 + 1h -> 15:10
    const next = getSchedulerStatus().find((s) => s.jobId === job.id)!.nextRun;
    expect(new Date(next).toISOString()).toBe(new Date("2026-12-28T15:10:00+08:00").toISOString());
  });
});

/**
 * Classifies whether a job failure was caused by an underlying network /
 * transport / connectivity issue (as opposed to business logic, auth, config,
 * or operator cancellation).
 *
 * Used by the scheduler to decide whether a failed run qualifies for deferred
 * hourly retry during ISP / server network fluctuations.
 */

const NON_NETWORK_PATTERNS: RegExp[] = [
  /\bJob cancelled\b/i,
  /^\s*Cancelled\s*$/i,
  // Account / Telegram auth & rate-limit errors must not be blindly retried
  /AUTH_KEY_DUPLICATED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|PHONE_NUMBER_BANNED|API_ID_INVALID|FLOOD_WAIT/i,
  // Business / assertion / configuration / AI-logic failures
  /Reply indicates failure/i,
  /Expected success indicator/i,
  /Page indicates failure/i,
  /Button .* not found/i,
  /not a callback button/i,
  /No message with buttons/i,
  /AI API error 4\d\d/i,
  /AI selection .* did not map/i,
  /AI API key not configured/i,
  /Account has no session/i,
  /No account linked/i,
  /No API credentials/i,
  /Emby username and password/i,
  /needs a target bot/i,
  /Unknown job type/i,
  /Unsupported custom action/i,
];

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ECONNABORTED",
  "ENETDOWN",
  "ESOCKETTIMEDOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

const NETWORK_MESSAGE_PATTERNS: RegExp[] = [
  // Node / OS / Undici transport errors
  /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|ECONNABORTED|ENETDOWN|ESOCKETTIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT|CLOSED))\b/,
  /\bfetch failed\b/i,
  /socket hang up/i,
  /connection reset by peer/i,
  /broken pipe/i,
  /network error/i,
  /network is unreachable/i,
  /client network socket disconnected/i,
  /tls handshake/i,
  /socks.*(?:timed? ?out|refused|failed|closed|unreachable)/i,
  // GramJS / MTProto transport & local RPC/connect timeouts
  /NetSocket was closed/i,
  /Cannot send requests while disconnected/i,
  /Maximum reconnection retries reached/i,
  /Connection closed/i,
  /Telegram .+ timed out/i,
  /\bRPC_CALL_FAIL\b|\bRPC_MCGET_FAIL\b/,
  /^\s*TIMEOUT\s*$/,
  // Fetch AbortSignal.timeout / outer watchdog / workflow deadline
  /The operation was aborted due to timeout/i,
  /Job execution timed out/i,
  /Workflow time limit reached/i,
  // Browser / Playwright network navigation failures (e.g. Mini App / web checkin)
  /net::ERR_/i,
  /Navigation timeout/i,
  /page\.goto:.*(?:Timeout|Target page, context or browser has been closed)/i,
];

function collectErrorSignals(err: unknown): { codes: string[]; texts: string[] } {
  const codes: string[] = [];
  const texts: string[] = [];
  const seen = new Set<unknown>();

  const visit = (value: unknown) => {
    if (value == null || seen.has(value)) return;
    if (typeof value === "string") {
      if (value) texts.push(value);
      return;
    }
    if (typeof value !== "object") {
      texts.push(String(value));
      return;
    }
    seen.add(value);
    const obj = value as Record<string, unknown>;
    if (typeof obj.code === "string" && obj.code) codes.push(obj.code);
    if (typeof obj.errorMessage === "string" && obj.errorMessage)
      texts.push(obj.errorMessage);
    if (typeof obj.message === "string" && obj.message) texts.push(obj.message);
    if (obj.cause) visit(obj.cause);
  };

  visit(err);
  return { codes, texts };
}

export function isNetworkFailure(err: unknown): boolean {
  const { codes, texts } = collectErrorSignals(err);
  const combined = texts.join("\n");

  if (!combined && codes.length === 0) return false;

  for (const pattern of NON_NETWORK_PATTERNS) {
    if (pattern.test(combined)) return false;
  }

  for (const code of codes) {
    if (NETWORK_ERROR_CODES.has(code)) return true;
  }

  for (const pattern of NETWORK_MESSAGE_PATTERNS) {
    if (pattern.test(combined)) return true;
  }

  return false;
}

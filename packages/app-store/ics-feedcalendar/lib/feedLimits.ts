// Feeds are downloaded on the app server during install and on every availability lookup,
// so each credential's total download must stay bounded in count, size and time.
export const MAX_ICS_FEED_URLS = 10;
export const MAX_ICS_FEED_BYTES = 5 * 1024 * 1024;
export const ICS_FEED_TIMEOUT_MS = 10_000;

export class IcsFeedTooLargeError extends Error {
  constructor(url: string) {
    super(`ICS feed ${url} exceeds the ${MAX_ICS_FEED_BYTES} byte limit`);
    this.name = "IcsFeedTooLargeError";
  }
}

export async function fetchIcsFeedText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(ICS_FEED_TIMEOUT_MS) });
  const body = response.body;
  if (!body) return "";

  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ICS_FEED_BYTES) {
    await body.cancel().catch(() => undefined);
    throw new IcsFeedTooLargeError(url);
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_ICS_FEED_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new IcsFeedTooLargeError(url);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

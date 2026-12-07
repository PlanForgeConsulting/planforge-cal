import { eventTypeMetaDataSchemaWithTypedApps } from "@calcom/app-store/zod-utils";
import { EventTypeMetaDataSchema } from "@calcom/prisma/zod-utils";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import BookingPageTagManager from "./BookingPageTagManager";

// next/script remembers script ids for the page lifetime and will not insert the
// same id again. These cases reuse app ids, so give each insertion a new id and
// keep the real loader: it still assigns the template text with innerHTML and
// appends the element (next 16.2.3, node_modules/next/dist/client/script.js).
vi.mock("next/script", async () => {
  const React = await import("react");
  const actual = await vi.importActual<typeof import("next/script")>("next/script");
  const ActualScript = actual.default;
  return {
    default: (props: { id?: string }) =>
      React.createElement(ActualScript, {
        ...props,
        id: `${props.id ?? "analytics"}-${Math.random().toString(16).slice(2)}`,
      }),
  };
});

/**
 * Analytics templates wrap these values in single-quoted JavaScript. This closes
 * that string so the assignment runs while the call is evaluated. next/script
 * (the installed 16.2.3 build) copies that source into a script element with
 * innerHTML and appends it; jsdom then runs it. The page script's `window`
 * binding is jsdom's VM global, so a property set there is not visible on the
 * test `window`. A document mutation is visible, and it only happens if the
 * owner string was executed.
 */
const MARK = "xss";

function breakout(): string {
  return `'+ (document.documentElement.dataset.${MARK}=1) +'`;
}

function breakoutRan(): boolean {
  return document.documentElement.dataset[MARK] === "1";
}

/**
 * A tracking snippet inserts https://www.googletagmanager.com/... which never
 * loads here. jsdom keeps later inline scripts behind that request, so the
 * next test would observe a script that has not run yet. Drop the stuck queue
 * before each render. The scripts under test still run through next/script.
 */
function dropStuckScriptQueue() {
  const implSymbol = Object.getOwnPropertySymbols(document).find((symbol) => symbol.description === "impl");
  if (!implSymbol) return;
  const impl = document[implSymbol as unknown as keyof Document] as {
    _queue?: { tail: QueueItem | null };
    _deferQueue?: { tail: QueueItem | null };
  };
  for (const queue of [impl._queue, impl._deferQueue]) {
    if (!queue) continue;
    let item = queue.tail;
    while (item) {
      const previous = item.prev ?? null;
      item.next = null;
      item.prev = null;
      item = previous;
    }
    queue.tail = null;
  }
}

type QueueItem = {
  prev?: QueueItem | null;
  next?: QueueItem | null;
};

function clearPageScripts() {
  dropStuckScriptQueue();
  document.querySelectorAll("script").forEach((node) => {
    node.remove();
  });
  delete document.documentElement.dataset[MARK];
}

/**
 * Event type create/update accepts metadata through EventTypeMetaDataSchema
 * (apps are an untyped record). The public booking page then parses that
 * stored object with eventTypeMetaDataSchemaWithTypedApps and passes it to
 * BookingPageTagManager. Rejection at either parse is the safe outcome.
 */
function renderStoredMetadata(metadataInput: unknown) {
  clearPageScripts();

  const saved = EventTypeMetaDataSchema.safeParse(metadataInput);
  if (!saved.success || !saved.data) return;
  const parsed = eventTypeMetaDataSchemaWithTypedApps.safeParse(saved.data);
  if (!parsed.success || !parsed.data) return;

  render(
    <BookingPageTagManager
      eventType={{
        metadata: parsed.data,
        price: 0,
        currency: "USD",
      }}
    />
  );
}

afterEach(() => {
  cleanup();
  clearPageScripts();
});

describe("booking page analytics tracking ids", () => {
  it("inserts a benign gtm id into the inline script", () => {
    renderStoredMetadata({
      apps: {
        gtm: { enabled: true, trackingId: "GTM-HARNESS" },
      },
    });

    const source = [...document.scripts].map((script) => script.textContent ?? "").join("\n");
    expect(source).toContain("GTM-HARNESS");
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a gtm tracking id", () => {
    renderStoredMetadata({
      apps: {
        gtm: { enabled: true, trackingId: breakout() },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a ga4 tracking id", () => {
    renderStoredMetadata({
      apps: {
        ga4: { enabled: true, trackingId: breakout() },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a posthog tracking id", () => {
    renderStoredMetadata({
      apps: {
        posthog: {
          enabled: true,
          TRACKING_ID: breakout(),
          API_HOST: "https://us.i.posthog.com",
        },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a posthog api host", () => {
    renderStoredMetadata({
      apps: {
        posthog: {
          enabled: true,
          TRACKING_ID: "phc_test",
          API_HOST: breakout(),
        },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a matomo url", () => {
    renderStoredMetadata({
      apps: {
        matomo: {
          enabled: true,
          MATOMO_URL: breakout(),
          SITE_ID: "1",
        },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a matomo site id", () => {
    renderStoredMetadata({
      apps: {
        matomo: {
          enabled: true,
          MATOMO_URL: "https://matomo.example",
          SITE_ID: breakout(),
        },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a meta pixel tracking id", () => {
    renderStoredMetadata({
      apps: {
        metapixel: { enabled: true, trackingId: breakout() },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script from a twipla site id", () => {
    renderStoredMetadata({
      apps: {
        twipla: { enabled: true, SITE_ID: breakout() },
      },
    });
    expect(breakoutRan()).toBe(false);
  });

  it("does not run script when the analytics app is disabled", () => {
    renderStoredMetadata({
      apps: {
        gtm: { enabled: false, trackingId: breakout() },
        ga4: { enabled: false, trackingId: breakout() },
        posthog: { enabled: false, TRACKING_ID: breakout(), API_HOST: breakout() },
        matomo: { enabled: false, MATOMO_URL: breakout(), SITE_ID: breakout() },
        metapixel: { enabled: false, trackingId: breakout() },
        twipla: { enabled: false, SITE_ID: breakout() },
      },
    });
    expect(breakoutRan()).toBe(false);
    const source = [...document.scripts].map((script) => script.textContent ?? "").join("\n");
    expect(source).not.toContain(`dataset.${MARK}`);
  });
});

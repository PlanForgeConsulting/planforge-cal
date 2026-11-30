import process from "node:process";
import type { GetServerSidePropsContext } from "next";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Session lookup and feature flags are not part of the redirect decision.
 * They are replaced so the signup loader can run without a database.
 * The redirect value itself is parsed and checked by the real loader.
 */
const { getServerSessionMock } = vi.hoisted(() => ({
  getServerSessionMock: vi.fn(),
}));

vi.mock("@calcom/features/auth/lib/getServerSession", () => ({
  getServerSession: (...args: unknown[]) => getServerSessionMock(...args),
}));

vi.mock("@calcom/features/flags/features.repository", () => ({
  FeaturesRepository: class FeaturesRepository {
    async checkIfFeatureIsEnabledGlobally() {
      return false;
    }
  },
}));

vi.mock("@calcom/prisma", () => ({
  default: {},
}));

type SignupHarness = {
  webappUrl: string;
  signedInLocation: (requestPath: string) => Promise<{ status: number; location: string }>;
  signedOutRedirectUrl: (requestPath: string) => Promise<string | null>;
};

async function loadHarness(): Promise<SignupHarness> {
  const constants = await import("@calcom/lib/constants");
  const { getServerSideProps } = await import("./getServerSideProps");
  const { withAppDirSsr } = await import("app/WithAppDirSsr");
  const { buildLegacyCtx } = await import("@lib/buildLegacyCtx");
  const { parseUrl } = await import("next/dist/shared/lib/router/utils/parse-url");
  const { getRedirectStatusCodeFromError, getURLFromRedirectError } = await import(
    "next/dist/client/components/redirect"
  );
  const { isRedirectError } = await import("next/dist/client/components/redirect-error");
  const { addPathPrefix } = await import("next/dist/shared/lib/router/utils/add-path-prefix");
  const { defaultConfig } = await import("next/dist/server/config-shared");

  const webappUrl = constants.WEBAPP_URL;
  // apps/web/next.config.ts does not set basePath, so the framework default applies.
  const basePath = defaultConfig.basePath;

  const contextFor = (requestPath: string) => {
    const parsed = parseUrl(requestPath);
    const headers = new Headers();
    const cookies = {
      getAll() {
        return [] as { name: string; value: string }[];
      },
    };
    return buildLegacyCtx(
      headers as unknown as Parameters<typeof buildLegacyCtx>[0],
      cookies as unknown as Parameters<typeof buildLegacyCtx>[1],
      {},
      parsed.query
    ) as GetServerSidePropsContext;
  };

  return {
    webappUrl,
    async signedInLocation(requestPath) {
      getServerSessionMock.mockResolvedValue({ user: { id: 1 } });
      let thrown: unknown;
      try {
        await withAppDirSsr(getServerSideProps)(contextFor(requestPath));
      } catch (error) {
        thrown = error;
      }
      if (!isRedirectError(thrown)) {
        throw thrown ?? new Error("signed-in signup loader did not redirect");
      }
      const url = getURLFromRedirectError(thrown);
      if (!url) {
        throw new Error("redirect error did not include a url");
      }
      return {
        status: getRedirectStatusCodeFromError(thrown),
        location: addPathPrefix(url, basePath),
      };
    },
    async signedOutRedirectUrl(requestPath) {
      getServerSessionMock.mockResolvedValue(null);
      const props = await withAppDirSsr(getServerSideProps)(contextFor(requestPath));
      const redirectUrl = props.redirectUrl;
      return typeof redirectUrl === "string" ? redirectUrl : null;
    },
  };
}

function signupPath(redirectValue: string): string {
  const params = new URLSearchParams();
  params.set("redirect", redirectValue);
  return `/signup?${params.toString()}`;
}

function browserDestination(location: string, site: string): URL {
  return new URL(location, site);
}

function expectBrowserStaysOnSite(location: string, site: string) {
  expect(browserDestination(location, site).origin).toBe(new URL(site).origin);
}

const ATTACKER_HOST = "attacker.example";

describe("signup redirect when the configured site URL has no port", () => {
  let harness: SignupHarness;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_WEBAPP_URL = "https://app.example.com";
    vi.resetModules();
    harness = await loadHarness();
    expect(harness.webappUrl).toBe("https://app.example.com");
  });

  it("keeps a same-origin redirect on the configured site", async () => {
    const safe = `${harness.webappUrl}/getting-started`;
    const { status, location } = await harness.signedInLocation(signupPath(safe));
    expect(status).toBe(307);
    expect(browserDestination(location, harness.webappUrl).href).toBe(new URL(safe).href);

    const redirectUrl = await harness.signedOutRedirectUrl(signupPath(safe));
    expect(redirectUrl).toBe(safe);
  });

  it("does not follow a redirect whose host only extends the site name", async () => {
    const attack = `${harness.webappUrl}.${ATTACKER_HOST}/login`;
    expect(attack.startsWith(harness.webappUrl)).toBe(true);
    expect(new URL(attack).hostname).toBe(`app.example.com.${ATTACKER_HOST}`);

    const { status, location } = await harness.signedInLocation(signupPath(attack));
    expect(status).toBe(307);
    expectBrowserStaysOnSite(location, harness.webappUrl);

    const redirectUrl = await harness.signedOutRedirectUrl(signupPath(attack));
    if (redirectUrl) expectBrowserStaysOnSite(redirectUrl, harness.webappUrl);
  });

  it("does not follow a redirect that puts the site name in the userinfo", async () => {
    const attack = `${harness.webappUrl}@${ATTACKER_HOST}/login`;
    expect(attack.startsWith(harness.webappUrl)).toBe(true);
    expect(new URL(attack).hostname).toBe(ATTACKER_HOST);

    const { status, location } = await harness.signedInLocation(signupPath(attack));
    expect(status).toBe(307);
    expectBrowserStaysOnSite(location, harness.webappUrl);

    const redirectUrl = await harness.signedOutRedirectUrl(signupPath(attack));
    if (redirectUrl) expectBrowserStaysOnSite(redirectUrl, harness.webappUrl);
  });

  it("does not follow a redirect whose host differs only after percent-decoding", async () => {
    // A second prefix check on this same string still passes, while the URL
    // parser used for the Location header reads a different host.
    const attack = `${harness.webappUrl}%2e${ATTACKER_HOST}/login`;
    expect(attack.startsWith(harness.webappUrl)).toBe(true);
    expect(new URL(attack).hostname).toBe(`app.example.com.${ATTACKER_HOST}`);

    const { status, location } = await harness.signedInLocation(signupPath(attack));
    expect(status).toBe(307);
    expectBrowserStaysOnSite(location, harness.webappUrl);

    const redirectUrl = await harness.signedOutRedirectUrl(signupPath(attack));
    if (redirectUrl) expectBrowserStaysOnSite(redirectUrl, harness.webappUrl);
  });

  it("does not follow a redirect on a different host", async () => {
    const attack = `https://${ATTACKER_HOST}/login`;
    const { location } = await harness.signedInLocation(signupPath(attack));
    expectBrowserStaysOnSite(location, harness.webappUrl);
    expect(browserDestination(location, harness.webappUrl).pathname).toBe("/");

    const redirectUrl = await harness.signedOutRedirectUrl(signupPath(attack));
    expect(redirectUrl).toBeNull();
  });

  it("does not use a second redirect value when the first one was the one compared", async () => {
    const safe = `${harness.webappUrl}/getting-started`;
    const attack = `${harness.webappUrl}@${ATTACKER_HOST}/login`;
    const params = new URLSearchParams();
    params.append("redirect", safe);
    params.append("redirect", attack);
    const requestPath = `/signup?${params.toString()}`;

    const { location } = await harness.signedInLocation(requestPath);
    expectBrowserStaysOnSite(location, harness.webappUrl);

    const redirectUrl = await harness.signedOutRedirectUrl(requestPath);
    if (redirectUrl) expectBrowserStaysOnSite(redirectUrl, harness.webappUrl);
  });
});

describe("signup redirect when the configured site URL includes a port", () => {
  let harness: SignupHarness;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_WEBAPP_URL = "http://app.cal.local:3000";
    vi.resetModules();
    harness = await loadHarness();
    expect(harness.webappUrl).toBe("http://app.cal.local:3000");
  });

  it("does not follow a redirect that puts the site name in the userinfo", async () => {
    const attack = `${harness.webappUrl}@${ATTACKER_HOST}/login`;
    expect(attack.startsWith(harness.webappUrl)).toBe(true);
    expect(new URL(attack).hostname).toBe(ATTACKER_HOST);

    const { status, location } = await harness.signedInLocation(signupPath(attack));
    expect(status).toBe(307);
    expectBrowserStaysOnSite(location, harness.webappUrl);

    const redirectUrl = await harness.signedOutRedirectUrl(signupPath(attack));
    if (redirectUrl) expectBrowserStaysOnSite(redirectUrl, harness.webappUrl);
  });

  it("keeps a same-origin redirect on the configured site", async () => {
    const safe = `${harness.webappUrl}/getting-started`;
    const { location } = await harness.signedInLocation(signupPath(safe));
    expect(browserDestination(location, harness.webappUrl).href).toBe(new URL(safe).href);
  });
});

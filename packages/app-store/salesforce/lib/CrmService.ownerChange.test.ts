import { setupAndTeardown } from "@calcom/testing/lib/bookingScenario/setupAndTeardown";
import type { CalendarEvent } from "@calcom/types/Calendar";
import type { CredentialPayload } from "@calcom/types/Credential";
import type { Contact, CrmEvent } from "@calcom/types/CrmService";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSalesforceCrmServiceWithSalesforceType } from "./CrmService";

/**
 * Owner-name filter for Salesforce record reassignment on booking.
 *
 * The configured name is the allow-list the booking sync already uses
 * (`filter.includes(ownerName)`). A later read of the same record must not
 * be able to authorize a different row than the one that was checked.
 */

const OWNER_NAME_FILTER = "Allowed Queue";
const HOST_EMAIL = "host@example.com";
const HOST_SALESFORCE_USER_ID = "005000000000001";
const BOOKER_EMAIL = "booker@example.com";
const SALESFORCE_EVENT_ID = "00U000000000001";
const OTHER_RECORD_ID = "003000000000099";

const CONTACT_ID = "003000000000001";
const LEAD_ID = "00Q000000000001";
const ACCOUNT_ID = "001000000000001";

type OwnerRecord = {
  Id?: string;
  OwnerId?: string;
  Owner?: { Name?: string | null } | null;
};

type OwnerWrite = {
  sobjectType: string;
  body: unknown;
};

const placeholderCredential = (): CredentialPayload => ({
  id: 1,
  type: "salesforce_crm",
  key: {
    access_token: "placeholder-access-token",
    refresh_token: "placeholder-refresh-token",
    instance_url: "https://example.invalid",
  },
  userId: 1,
  appId: "salesforce",
  teamId: null,
  invalid: false,
  user: {
    email: "integration-user@example.com",
  },
  delegationCredentialId: null,
  encryptedKey: null,
});

const bookingEvent = (): CalendarEvent =>
  ({
    uid: "booking-uid",
    type: "salesforce-sync",
    title: "Intro",
    startTime: "2026-01-15T15:00:00.000Z",
    endTime: "2026-01-15T15:30:00.000Z",
    location: "Office",
    additionalNotes: "",
    organizer: {
      name: "Meeting Host",
      email: HOST_EMAIL,
      timeZone: "UTC",
      language: { translate: (key: string) => key, locale: "en" },
    },
    attendees: [
      {
        name: "Booker",
        email: BOOKER_EMAIL,
        timeZone: "UTC",
        language: { translate: (key: string) => key, locale: "en" },
      },
    ],
  }) as CalendarEvent;

const recordTypeForId = (recordId: string) => {
  switch (recordId.substring(0, 3)) {
    case "00Q":
      return "Lead";
    case "001":
      return "Account";
    default:
      return "Contact";
  }
};

describe("Salesforce booking sync owner-name filter", () => {
  setupAndTeardown();

  let query: ReturnType<typeof vi.fn>;
  let eventCreates: unknown[];
  let ownerWrites: OwnerWrite[];

  beforeEach(() => {
    query = vi.fn();
    eventCreates = [];
    ownerWrites = [];
  });

  const runBookingSync = async ({
    recordId,
    appOptions,
    checkedRecords,
    rereadRecords,
    hostSalesforceUserId = HOST_SALESFORCE_USER_ID,
    contacts,
  }: {
    recordId: string;
    appOptions: Record<string, unknown>;
    checkedRecords: OwnerRecord[];
    rereadRecords: OwnerRecord[];
    hostSalesforceUserId?: string | null;
    contacts?: Contact[];
  }) => {
    const service = createSalesforceCrmServiceWithSalesforceType(placeholderCredential(), appOptions, true);
    let ownerNameQueryCount = 0;

    query.mockImplementation(async (soql: string) => {
      if (soql.includes("FROM User")) {
        if (!hostSalesforceUserId) return { records: [] };
        return { records: [{ Id: hostSalesforceUserId, Email: HOST_EMAIL }] };
      }

      if (soql.includes("Owner.Name")) {
        ownerNameQueryCount += 1;
        // The first read is the one the name check must use. A second read
        // returns a different record so a check-then-reread still fails.
        return ownerNameQueryCount === 1 ? { records: checkedRecords } : { records: rereadRecords };
      }

      throw new Error(`Unexpected Salesforce query: ${soql}`);
    });

    const connection = {
      query,
      search: vi.fn(),
      sobject: vi.fn((sobjectType: string) => ({
        create: vi.fn(async (body: unknown) => {
          eventCreates.push({ sobjectType, body });
          return { success: true, id: SALESFORCE_EVENT_ID };
        }),
        update: vi.fn(async (body: unknown) => {
          ownerWrites.push({ sobjectType, body });
          return { success: true, id: recordId };
        }),
      })),
    };

    (service as unknown as { conn: Promise<typeof connection> }).conn = Promise.resolve(connection);

    let result: CrmEvent | undefined;
    let thrown: unknown;
    try {
      result = await service.createEvent(bookingEvent(), contacts ?? [{ id: recordId, email: BOOKER_EMAIL }]);
    } catch (error) {
      thrown = error;
    }

    const ownerNameQueries = query.mock.calls
      .map((call) => String(call[0]))
      .filter((soql) => soql.includes("Owner.Name"));

    const ownerReassignments = ownerWrites.filter((write) => {
      if (typeof write.body !== "object" || write.body === null) return false;
      return "OwnerId" in write.body;
    });

    return { result, thrown, ownerNameQueries, ownerReassignments, eventCreates };
  };

  const enabledFilter = {
    onBookingChangeRecordOwner: true,
    onBookingChangeRecordOwnerName: OWNER_NAME_FILTER,
  };

  const outsideOwner = (): OwnerRecord[] => [
    { Id: CONTACT_ID, OwnerId: "005000000000002", Owner: { Name: "Outside Owner" } },
  ];

  const assertRefused = (outcome: Awaited<ReturnType<typeof runBookingSync>>, recordId: string) => {
    expect(outcome.thrown).toBeUndefined();
    expect(outcome.result?.id).toBe(SALESFORCE_EVENT_ID);
    expect(outcome.eventCreates).toHaveLength(1);
    expect(outcome.ownerNameQueries).toHaveLength(1);
    expect(outcome.ownerNameQueries[0]).toContain(recordId);
    expect(outcome.ownerReassignments).toEqual([]);
  };

  it("does not reassign a contact when the current owner name is outside the filter", async () => {
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: enabledFilter,
      checkedRecords: [{ OwnerId: "005000000000002", Owner: { Name: "Outside Owner" } }],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    assertRefused(outcome, CONTACT_ID);
  });

  it("does not reassign a lead when the current owner name is outside the filter", async () => {
    const outcome = await runBookingSync({
      recordId: LEAD_ID,
      appOptions: enabledFilter,
      checkedRecords: [{ OwnerId: "005000000000002", Owner: { Name: "Outside Owner" } }],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    assertRefused(outcome, LEAD_ID);
  });

  it("does not reassign an account-prefixed record when the current owner name is outside the filter", async () => {
    const outcome = await runBookingSync({
      recordId: ACCOUNT_ID,
      appOptions: enabledFilter,
      checkedRecords: [{ OwnerId: "005000000000002", Owner: { Name: "Outside Owner" } }],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    assertRefused(outcome, ACCOUNT_ID);
  });

  it.each([
    { label: "owner is null", checkedRecords: [{ OwnerId: "005000000000002", Owner: null }] },
    { label: "owner name is null", checkedRecords: [{ OwnerId: "005000000000002", Owner: { Name: null } }] },
    { label: "owner name is absent", checkedRecords: [{ OwnerId: "005000000000002" }] },
  ])("does not reassign a contact when the current $label", async ({ checkedRecords }) => {
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: enabledFilter,
      checkedRecords,
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    assertRefused(outcome, CONTACT_ID);
  });

  it("does not reassign a contact when the owner lookup returns no row", async () => {
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: enabledFilter,
      checkedRecords: [],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    assertRefused(outcome, CONTACT_ID);
  });

  it("does not reassign a lead when the owner lookup returns no row", async () => {
    const outcome = await runBookingSync({
      recordId: LEAD_ID,
      appOptions: enabledFilter,
      checkedRecords: [],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    assertRefused(outcome, LEAD_ID);
  });

  it("reassigns only the checked contact when its owner name is in the filter", async () => {
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: enabledFilter,
      checkedRecords: [{ Id: CONTACT_ID, OwnerId: "005000000000002", Owner: { Name: "Allowed Queue" } }],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Outside Owner" } }],
    });

    expect(outcome.thrown).toBeUndefined();
    expect(outcome.ownerNameQueries).toHaveLength(1);
    expect(outcome.ownerNameQueries[0]).toContain(CONTACT_ID);
    expect(outcome.ownerReassignments).toEqual([
      {
        sobjectType: "Contact",
        body: { Id: CONTACT_ID, OwnerId: HOST_SALESFORCE_USER_ID },
      },
    ]);
  });

  it("reassigns only the checked lead when its owner name is contained in the filter", async () => {
    const outcome = await runBookingSync({
      recordId: LEAD_ID,
      appOptions: {
        onBookingChangeRecordOwner: true,
        onBookingChangeRecordOwnerName: "Prefix Allowed Queue Suffix",
      },
      checkedRecords: [{ Id: LEAD_ID, OwnerId: "005000000000002", Owner: { Name: "Allowed Queue" } }],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Outside Owner" } }],
    });

    expect(outcome.thrown).toBeUndefined();
    expect(outcome.ownerNameQueries).toHaveLength(1);
    expect(outcome.ownerNameQueries[0]).toContain(LEAD_ID);
    expect(outcome.ownerReassignments).toEqual([
      {
        sobjectType: "Lead",
        body: { Id: LEAD_ID, OwnerId: HOST_SALESFORCE_USER_ID },
      },
    ]);
  });

  it("does not reassign when owner change is turned off", async () => {
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: {
        onBookingChangeRecordOwner: false,
        onBookingChangeRecordOwnerName: OWNER_NAME_FILTER,
      },
      checkedRecords: outsideOwner(),
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
    });

    expect(outcome.thrown).toBeUndefined();
    expect(outcome.result?.id).toBe(SALESFORCE_EVENT_ID);
    expect(outcome.ownerNameQueries).toEqual([]);
    expect(outcome.ownerReassignments).toEqual([]);
  });

  it("does not reassign when the meeting host has no Salesforce user", async () => {
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: enabledFilter,
      checkedRecords: [{ OwnerId: "005000000000002", Owner: { Name: "Allowed Queue" } }],
      rereadRecords: [{ Id: OTHER_RECORD_ID, OwnerId: "005000000000003", Owner: { Name: "Allowed Queue" } }],
      hostSalesforceUserId: null,
    });

    expect(outcome.thrown).toBeUndefined();
    expect(outcome.result?.id).toBe(SALESFORCE_EVENT_ID);
    expect(outcome.ownerNameQueries).toEqual([]);
    expect(outcome.ownerReassignments).toEqual([]);
  });

  it("reassigns the first matched contact and not a later attendee", async () => {
    const secondContactId = "003000000000002";
    const outcome = await runBookingSync({
      recordId: CONTACT_ID,
      appOptions: enabledFilter,
      checkedRecords: [{ Id: CONTACT_ID, OwnerId: "005000000000002", Owner: { Name: "Allowed Queue" } }],
      rereadRecords: [{ Id: secondContactId, OwnerId: "005000000000003", Owner: { Name: "Outside Owner" } }],
      contacts: [
        { id: CONTACT_ID, email: BOOKER_EMAIL },
        { id: secondContactId, email: "guest@example.com" },
      ],
    });

    expect(outcome.thrown).toBeUndefined();
    expect(outcome.ownerNameQueries).toHaveLength(1);
    expect(outcome.ownerNameQueries[0]).toContain(CONTACT_ID);
    expect(outcome.ownerNameQueries[0]).not.toContain(secondContactId);
    expect(outcome.ownerReassignments).toEqual([
      {
        sobjectType: recordTypeForId(CONTACT_ID),
        body: { Id: CONTACT_ID, OwnerId: HOST_SALESFORCE_USER_ID },
      },
    ]);
  });
});

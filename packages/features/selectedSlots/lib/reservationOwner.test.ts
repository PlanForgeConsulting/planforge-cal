import { describe, expect, it } from "vitest";
import {
  getReservationNetwork,
  getReservationUidPrefix,
  isReservableSlotRange,
  resolveReservationUid,
} from "./reservationOwner";

describe("getReservationNetwork", () => {
  it("keys IPv4 callers by address", () => {
    expect(getReservationNetwork("203.0.113.7")).toBe("203.0.113.7");
    expect(getReservationNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("keys IPv6 callers by their /64 network", () => {
    expect(getReservationNetwork("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(getReservationNetwork("2001:0db8:0001:0002:ffff:ffff:ffff:fffe")).toBe("2001:db8:1:2::/64");
    expect(getReservationNetwork("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });

  it("groups callers without an address together", () => {
    expect(getReservationNetwork(undefined)).toBe(getReservationNetwork(""));
  });
});

describe("resolveReservationUid", () => {
  it("mints uids scoped to the caller's network", () => {
    const first = resolveReservationUid({ ip: "2001:db8:1:2::10" });
    const second = resolveReservationUid({ ip: "2001:db8:1:2::20" });

    expect(first.uid).not.toBe(second.uid);
    expect(first.uidPrefix).toBe(second.uidPrefix);
    expect(first.uid.startsWith(first.uidPrefix)).toBe(true);
    expect(getReservationUidPrefix("203.0.113.7")).not.toBe(first.uidPrefix);
  });

  it("keeps an existing uid only when it belongs to the caller's network", () => {
    const { uid } = resolveReservationUid({ ip: "203.0.113.7" });

    expect(resolveReservationUid({ ip: "203.0.113.7", existingUid: uid }).uid).toBe(uid);
    expect(resolveReservationUid({ ip: "198.51.100.1", existingUid: uid }).uid).not.toBe(uid);
    expect(resolveReservationUid({ ip: "203.0.113.7", existingUid: "chosen-by-client" }).uid).not.toBe(
      "chosen-by-client"
    );
  });
});

describe("isReservableSlotRange", () => {
  const start = "2050-01-03T09:00:00.000Z";

  it("accepts the event length and its alternative durations", () => {
    expect(
      isReservableSlotRange({
        slotUtcStartDate: start,
        slotUtcEndDate: "2050-01-03T10:00:00.000Z",
        eventLength: 60,
      })
    ).toBe(true);
    expect(
      isReservableSlotRange({
        slotUtcStartDate: start,
        slotUtcEndDate: "2050-01-03T09:30:00.000Z",
        eventLength: 60,
        multipleDuration: [30, 60],
      })
    ).toBe(true);
  });

  it("rejects ranges longer than a bookable slot or reversed ranges", () => {
    expect(
      isReservableSlotRange({
        slotUtcStartDate: start,
        slotUtcEndDate: "2050-01-04T09:00:00.000Z",
        eventLength: 60,
      })
    ).toBe(false);
    expect(
      isReservableSlotRange({
        slotUtcStartDate: start,
        slotUtcEndDate: "2050-01-03T08:00:00.000Z",
        eventLength: 60,
      })
    ).toBe(false);
    expect(
      isReservableSlotRange({ slotUtcStartDate: "not-a-date", slotUtcEndDate: start, eventLength: 60 })
    ).toBe(false);
  });
});

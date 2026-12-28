import { createHmac } from "node:crypto";
import process from "node:process";
import { v4 as uuid } from "uuid";

const UNKNOWN_NETWORK = "unknown";

function expandIpv6Groups(address: string): string[] | null {
  const [head, tail, ...rest] = address.split("::");
  if (rest.length > 0) return null;
  const headGroups = head ? head.split(":") : [];
  if (tail === undefined) return headGroups.length === 8 ? headGroups : null;
  const tailGroups = tail ? tail.split(":") : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  if (missing < 1) return null;
  return [...headGroups, ...Array<string>(missing).fill("0"), ...tailGroups];
}

/**
 * IPv6 clients usually control a whole /64, so keying on the full address would let one client
 * rotate through unlimited identities.
 */
export function getReservationNetwork(ip: string | null | undefined): string {
  const address = ip?.trim().toLowerCase().split("%")[0];
  if (!address) return UNKNOWN_NETWORK;
  if (!address.includes(":")) return address;

  const ipv4Mapped = address.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (ipv4Mapped?.[1]) return ipv4Mapped[1];

  const groups = expandIpv6Groups(address);
  if (!groups || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return address;
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

/**
 * Anonymous slot holds are owned by the caller's network rather than by a client-supplied id, so
 * omitting or swapping the `uid` cookie cannot mint additional concurrent holds.
 */
export function getReservationUidPrefix(ip: string | null | undefined): string {
  const ownerKey = createHmac("sha256", process.env.NEXTAUTH_SECRET ?? "")
    .update(`selected-slot-owner:${getReservationNetwork(ip)}`)
    .digest("hex")
    .slice(0, 16);
  return `${ownerKey}-`;
}

export function resolveReservationUid({
  ip,
  existingUid,
}: {
  ip: string | null | undefined;
  existingUid?: string | null;
}): { uid: string; uidPrefix: string } {
  const uidPrefix = getReservationUidPrefix(ip);
  if (existingUid?.startsWith(uidPrefix)) return { uid: existingUid, uidPrefix };
  return { uid: `${uidPrefix}${uuid()}`, uidPrefix };
}

export function isReservableSlotRange({
  slotUtcStartDate,
  slotUtcEndDate,
  eventLength,
  multipleDuration,
}: {
  slotUtcStartDate: string | Date;
  slotUtcEndDate: string | Date;
  eventLength: number;
  multipleDuration?: number[] | null;
}): boolean {
  const start = new Date(slotUtcStartDate).getTime();
  const end = new Date(slotUtcEndDate).getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return false;

  const durationInMinutes = (end - start) / 60_000;
  const allowedDurations = new Set([eventLength, ...(multipleDuration ?? [])]);
  return allowedDurations.has(durationInMinutes);
}

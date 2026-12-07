import { MembershipRole } from "@calcom/prisma/enums";
import type { UserTableUser } from "@calcom/web/modules/users/components/UserTable/types";
import { describe, expect, it } from "vitest";
import { generateCsvRawForMembersTable } from "./UserListTableUtils";

const FORMULA_PREFIX = /^=|^\+|^-|^@|^\t|^\r/;
const COMMAND_PAYLOAD = "=cmd|' /C calc'!A0";
const HYPERLINK_PAYLOAD = '=HYPERLINK("https://example.invalid","n")';

const headers = ["Members", "Link", "Role", "Teams", "Department"];

const member: UserTableUser = {
  id: 1,
  username: "member",
  name: "Member",
  email: "member@example.com",
  timeZone: "UTC",
  role: MembershipRole.MEMBER,
  bio: null,
  avatarUrl: null,
  accepted: true,
  completedOnboarding: true,
  teams: [],
  attributes: [],
  lastActiveAt: new Date(),
  createdAt: null,
  updatedAt: null,
};

function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (inQuotes) {
      if (char === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    if (char === "\r" && csv[i + 1] === "\n") {
      continue;
    }
    field += char;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function expectNeutralized(cell: string, payload: string) {
  expect(cell.startsWith("'")).toBe(true);
  expect(cell.slice(1)).toBe(payload);
  expect(FORMULA_PREFIX.test(cell)).toBe(false);
}

describe("members table CSV formula neutralization", () => {
  it("prefixes formula text in every members-export cell a person can set", () => {
    const csv = generateCsvRawForMembersTable(
      headers,
      [
        {
          ...member,
          email: "+1+1@example.com",
          username: "member",
          role: COMMAND_PAYLOAD,
          teams: [
            { id: 1, name: COMMAND_PAYLOAD, slug: "one" },
            { id: 2, name: "Second", slug: "two" },
          ],
          attributes: [{ attributeId: "attr1", value: HYPERLINK_PAYLOAD }],
        },
      ],
      ["attr1"],
      "https://acme.example"
    );
    const [header, data] = parseCsv(csv);

    expect(header).toEqual(headers);
    expectNeutralized(data[0], "+1+1@example.com");
    expect(data[1]).toBe("https://acme.example/member");
    expectNeutralized(data[2], COMMAND_PAYLOAD);
    expectNeutralized(data[3], `${COMMAND_PAYLOAD},Second`);
    expectNeutralized(data[4], HYPERLINK_PAYLOAD);
  });

  it("does not prefix ordinary member rows", () => {
    const csv = generateCsvRawForMembersTable(
      headers,
      [
        {
          ...member,
          teams: [{ id: 1, name: "Engineering", slug: "eng" }],
          attributes: [{ attributeId: "attr1", value: "Support" }],
        },
      ],
      ["attr1"],
      "https://acme.example"
    );
    const [, data] = parseCsv(csv);

    expect(data).toEqual([
      "member@example.com",
      "https://acme.example/member",
      MembershipRole.MEMBER,
      "Engineering",
      "Support",
    ]);
  });
});

import { Blob as NodeBlob } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadAsCsv, objectsToCsv, sanitizeValue } from "./csvUtils";

/**
 * Spreadsheet programs treat a cell as a formula when its text starts with one of these.
 * Neutralization is a leading single quote on that text, applied before CSV quoting.
 */
const FORMULA_PREFIX = /^=|^\+|^-|^@|^\t|^\r/;

const HYPERLINK_PAYLOAD = '=HYPERLINK("https://example.invalid","n")';
const COMMAND_PAYLOAD = "=cmd|' /C calc'!A0";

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

async function captureDownloadedCsv(
  data: string | Record<string, unknown>[],
  filename: string
): Promise<string> {
  const contents: Array<Promise<string>> = [];
  const anchor = { href: "", download: "", click() {} };
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("window", {
    URL: {
      createObjectURL: (blob: Blob) => {
        const file = blob as unknown as { text: () => Promise<string> };
        contents.push(file.text());
        return "blob:bookings";
      },
      revokeObjectURL: () => {},
    },
  });
  vi.stubGlobal("document", {
    createElement: () => anchor,
  });

  try {
    downloadAsCsv(data, filename);
  } finally {
    vi.unstubAllGlobals();
  }

  expect(contents).toHaveLength(1);
  expect(anchor.download).toBe(filename);
  return contents[0];
}

describe("csv formula neutralization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["equals command", COMMAND_PAYLOAD],
    ["equals hyperlink", HYPERLINK_PAYLOAD],
    ["plus", "+1+1"],
    ["minus", "-2+3"],
    ["at", "@SUM(1+1)"],
    ["tab", "\t=1+1"],
    ["carriage return", "\r=1+1"],
  ])("prefixes a %s payload with a single quote", (_label, payload) => {
    const parsed = parseCsv(sanitizeValue(payload));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toHaveLength(1);
    expectNeutralized(parsed[0][0], payload);
  });

  it("keeps ordinary text, commas, and quotes unchanged", () => {
    expect(parseCsv(sanitizeValue("Alice"))[0][0]).toBe("Alice");
    expect(parseCsv(sanitizeValue("Alice, Bob"))[0][0]).toBe("Alice, Bob");
    expect(parseCsv(sanitizeValue('Alice "A"'))[0][0]).toBe('Alice "A"');
    expect(parseCsv(sanitizeValue("30"))[0][0]).toBe("30");
    expect(sanitizeValue("")).toBe("");
  });

  it("neutralizes formula characters in every bookings export column, including headers", () => {
    const csv = objectsToCsv([
      {
        [COMMAND_PAYLOAD]: "uid",
        title: HYPERLINK_PAYLOAD,
        attendee_name: `${COMMAND_PAYLOAD}; Alice`,
        email: "+1+1@example.com",
        location: "-2+3,room",
      },
    ]);
    const [header, data] = parseCsv(csv);

    expectNeutralized(header[0], COMMAND_PAYLOAD);
    expect(header.slice(1)).toEqual(["title", "attendee_name", "email", "location"]);
    expect(data[0]).toBe("uid");
    expectNeutralized(data[1], HYPERLINK_PAYLOAD);
    expectNeutralized(data[2], `${COMMAND_PAYLOAD}; Alice`);
    expectNeutralized(data[3], "+1+1@example.com");
    expectNeutralized(data[4], "-2+3,room");
  });

  it("writes a neutralized file when the bookings export passes row objects", async () => {
    const rows = [
      {
        attendee_name: COMMAND_PAYLOAD,
        email: "booker@example.com",
        title: "30 min",
        location: HYPERLINK_PAYLOAD,
      },
    ];
    const downloaded = await captureDownloadedCsv(rows, "bookings-upcoming.csv");
    const [, data] = parseCsv(downloaded);

    expectNeutralized(data[0], COMMAND_PAYLOAD);
    expect(data[1]).toBe("booker@example.com");
    expect(data[2]).toBe("30 min");
    expectNeutralized(data[3], HYPERLINK_PAYLOAD);
  });

  it("neutralizes a prebuilt CSV string instead of writing its formula cells through", async () => {
    const prebuilt = [
      "name,note",
      `"Alice, Bob","${HYPERLINK_PAYLOAD.replace(/"/g, '""')}"`,
      `safe,${COMMAND_PAYLOAD}`,
    ].join("\n");
    const downloaded = await captureDownloadedCsv(prebuilt, "members.csv");
    const [header, quotedRow, plainRow] = parseCsv(downloaded);

    expect(header).toEqual(["name", "note"]);
    expect(quotedRow[0]).toBe("Alice, Bob");
    expectNeutralized(quotedRow[1], HYPERLINK_PAYLOAD);
    expect(plainRow[0]).toBe("safe");
    expectNeutralized(plainRow[1], COMMAND_PAYLOAD);
  });
});

// Spreadsheet programs evaluate a cell as a formula when it starts with one of these characters,
// in some locales also their full-width forms, and some skip leading whitespace before checking.
const FORMULA_PREFIX = /^[\t\r\n]|^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;

const parseCsv = (csv: string): string[][] => {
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
    if (char === "\n" || (char === "\r" && csv[i + 1] === "\n")) {
      if (char === "\r") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += char;
  }

  if (field.length > 0 || row.length > 0 || inQuotes) {
    row.push(field);
    rows.push(row);
  }

  return rows;
};

export const downloadAsCsv = (data: string | Record<string, any>[], filename: string) => {
  // If data is an array of objects, convert it to CSV string
  const csvString = typeof data === "string" ? sanitizeCsvString(data) : objectsToCsv(data);

  // Create a Blob from the text data
  const blob = new Blob([csvString], { type: "text/plain" });

  // Create an Object URL for the Blob
  const url = window.URL.createObjectURL(blob);

  // Create a download link
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;

  // Simulate a click event to trigger the download
  a.click();

  // Release the Object URL to free up memory
  window.URL.revokeObjectURL(url);
};

export const objectsToCsv = (data: Record<string, any>[]): string => {
  if (!data.length) return "";

  // Get headers from the first object
  const headers = Object.keys(data[0]);

  // Create CSV rows
  const csvRows = [
    // Header row
    headers
      .map((header) => sanitizeValue(header))
      .join(","),
    // Data rows
    ...data.map((row) =>
      headers
        .map((header) => {
          const value = row[header];
          return sanitizeValue(value?.toString() ?? "");
        })
        .join(",")
    ),
  ];

  return csvRows.join("\n");
};

export const neutralizeFormula = (value: string): string => {
  if (FORMULA_PREFIX.test(value)) {
    return `'${value}`;
  }
  return value;
};

export const sanitizeValue = (value: string): string => {
  // Neutralize formulas first so the leading quote ends up inside any CSV quoting below.
  const neutralized = neutralizeFormula(value);
  // handling these cases:
  // 1. quotes - we need to double quotes for CSV
  // 2. commas
  // 3. newlines and carriage returns
  if (neutralized.includes('"')) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  if (neutralized.includes(",") || neutralized.includes("\n") || neutralized.includes("\r")) {
    return `"${neutralized}"`;
  }
  return neutralized;
};

/**
 * Re-serializes a CSV string built elsewhere so every cell goes through `sanitizeValue`,
 * regardless of how the caller escaped it.
 */
export const sanitizeCsvString = (csv: string): string => {
  const body = parseCsv(csv)
    .map((row) => row.map((cell) => sanitizeValue(cell)).join(","))
    .join("\n");
  if (/\r?\n$/.test(csv)) {
    return `${body}\n`;
  }
  return body;
};

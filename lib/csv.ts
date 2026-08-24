/**
 * A small RFC 4180 CSV reader.
 *
 * Written by hand rather than pulled in as a dependency: merchant order files
 * come out of Excel and Google Sheets, which means quoted fields containing
 * commas ("Rue Hassan II, Casablanca"), doubled quotes, CRLF line endings and a
 * UTF-8 BOM - and nothing beyond that. A parser that handles those four cases
 * is thirty lines; the interesting part of a CSV import is the validation that
 * happens afterwards, not the tokenising.
 *
 * Splitting on commas naively would be the classic bug here: it turns one
 * customer with a comma in their name into a row that silently shifts every
 * later column, so the phone number ends up in the amount field.
 */

export type CsvRow = Record<string, string>;

/** Splits raw CSV text into rows of raw cells. Empty trailing lines dropped. */
export function parseCsvCells(text: string): string[][] {
  // Strip the BOM Excel writes; otherwise the first header becomes "﻿id".
  const input = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        // "" inside a quoted field is a literal quote.
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      // Swallow the \n of a \r\n pair rather than emitting a blank row.
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/**
 * Rows keyed by header name. Headers are lowercased and spaces/dashes folded to
 * underscores, so "Customer Name", "customer-name" and "customer_name" all
 * arrive as customer_name - merchants export from different tools and should
 * not have to rename columns to match ours.
 */
export function parseCsv(text: string): { headers: string[]; rows: CsvRow[] } {
  const cells = parseCsvCells(text);
  if (cells.length === 0) return { headers: [], rows: [] };

  const headers = cells[0].map((h) =>
    h
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_")
  );

  const rows = cells.slice(1).map((line) => {
    const row: CsvRow = {};
    headers.forEach((header, index) => {
      row[header] = (line[index] ?? "").trim();
    });
    return row;
  });

  return { headers, rows };
}

// Tool call arguments as the trace dialog shows them: every runtime's call
// content that is JSON becomes key/value rows. Non-JSON stays text, and a
// JSON string or number is not a table.

/** A value as the table shows it: nested objects are one whole JSON value,
 *  never flattened into invented multi-level columns. */
export function tableValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

/** Object content becomes key/value rows, array content index/value rows.
 *  Empty containers and scalar JSON are left to the raw-text view. */
export function jsonCallRows(raw: string): [string, string][] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.length ? parsed.map((value, index): [string, string] => [`[${index}]`, tableValue(value)]) : null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const rows = Object.entries(parsed as Record<string, unknown>).map(([key, value]): [string, string] => [key, tableValue(value)]);
    return rows.length ? rows : null;
  } catch {
    return null;
  }
}

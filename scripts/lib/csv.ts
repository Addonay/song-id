// Streaming RFC 4180 CSV reader (quoted fields may contain newlines).
import { createReadStream } from "node:fs";

export async function* readCsv(path: string): AsyncGenerator<string[]> {
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  let pendingQuote = false;
  for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 })) {
    const s = chunk as string;
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (pendingQuote) {
        pendingQuote = false;
        if (c === '"') {
          field += '"';
          i++;
          continue;
        }
        inQuotes = false;
      }
      if (inQuotes) {
        const q = s.indexOf('"', i);
        if (q === -1) {
          field += s.slice(i);
          i = s.length;
        } else {
          field += s.slice(i, q);
          pendingQuote = true;
          i = q + 1;
        }
        continue;
      }
      if (c === '"') inQuotes = true;
      else if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\n") {
        row.push(field.endsWith("\r") ? field.slice(0, -1) : field);
        yield row;
        row = [];
        field = "";
      } else field += c;
      i++;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    yield row;
  }
}

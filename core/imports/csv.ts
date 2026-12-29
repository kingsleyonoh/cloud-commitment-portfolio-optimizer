export class CsvRowLimitError extends Error {
  readonly maxRows: number;

  constructor(maxRows: number) {
    super(`CSV row count exceeds maximum (${maxRows}).`);
    this.name = "CsvRowLimitError";
    this.maxRows = maxRows;
  }
}

export interface ParseCsvOptions {
  maxRows?: number;
}

export function parseCsv(text: string, options: ParseCsvOptions = {}): string[][] {
  const maxRows = options.maxRows;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  const pushRow = (): void => {
    row.push(cell);
    if (row.some((value) => value.trim() !== "")) {
      if (maxRows !== undefined && rows.length >= maxRows) {
        throw new CsvRowLimitError(maxRows);
      }
      rows.push(row);
    }
    row = [];
    cell = "";
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        cell += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n") {
      pushRow();
    } else if (character !== "\r") {
      cell += character;
    }
  }
  if (cell !== "" || row.length > 0) {
    pushRow();
  }
  return rows;
}

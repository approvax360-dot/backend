import ExcelJS from 'exceljs';

/**
 * Convert ExcelJS worksheet to JSON array (like XLSX sheet_to_json)
 */
export function sheetToJson(worksheet: ExcelJS.Worksheet): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  let headers: string[] = [];
  let isFirst = true;
  worksheet.eachRow((row) => {
    const values = row.values as unknown[];
    if (!values || values.length <= 1) return;
    if (isFirst) {
      headers = [];
      for (let i = 1; i < values.length; i++) {
        headers.push(String(values[i] ?? ''));
      }
      isFirst = false;
    } else {
      const obj: Record<string, unknown> = {};
      for (let i = 1; i < values.length; i++) {
        obj[headers[i - 1] || `Column${i}`] = values[i];
      }
      rows.push(obj);
    }
  });
  return rows;
}

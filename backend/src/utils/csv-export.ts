/** 管理后台同步 CSV 导出上限；超过时明确返回 409，禁止静默截断。 */
export const CSV_EXPORT_MAX_ROWS = 10_000;

export function csvCell(value: unknown): string {
  if (value == null) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvUtcTime(value: unknown): string {
  const timestamp = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  return new Date(timestamp).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/**
 * 流式输出 UTF-8 BOM CSV。rows 仍由 D1 有上限查询提供，但响应不会再复制成一份巨型字符串。
 */
export function csvResponse(
  filename: string,
  headers: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  footerRows: ReadonlyArray<ReadonlyArray<unknown>> = [],
): Response {
  const encoder = new TextEncoder();
  let cursor = -1;
  const allRows: ReadonlyArray<ReadonlyArray<unknown>> = [headers, ...rows, ...footerRows];
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (cursor === -1) {
        controller.enqueue(encoder.encode('\uFEFF'));
        cursor = 0;
      }
      const end = Math.min(cursor + 256, allRows.length);
      if (cursor < end) {
        const chunk = allRows.slice(cursor, end).map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
        controller.enqueue(encoder.encode(chunk));
        cursor = end;
      }
      if (cursor >= allRows.length) controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
      'X-Export-Timezone': 'UTC',
      'X-Export-Row-Count': String(rows.length),
    },
  });
}

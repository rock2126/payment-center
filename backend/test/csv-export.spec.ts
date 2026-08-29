import { describe, expect, it } from 'vitest';
import { CSV_EXPORT_MAX_ROWS, csvResponse, csvUtcTime } from '../src/utils/csv-export';

describe('asset-admin CSV export contract', () => {
  it('streams UTF-8 BOM CSV with Excel-safe escaping and UTC time', async () => {
    const response = csvResponse('测试 export.csv', ['中文', '备注'], [['a,b', 'say "hi"']]);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const body = new TextDecoder().decode(bytes);
    expect(body).toContain('中文,备注\r\n"a,b","say ""hi"""\r\n');
    expect(response.headers.get('Content-Disposition')).toContain('filename="___export.csv"');
    expect(response.headers.get('X-Export-Timezone')).toBe('UTC');
    expect(csvUtcTime(1756252800000)).toMatch(/ UTC$/);
  });

  it('defines an explicit bounded synchronous export limit', () => {
    expect(CSV_EXPORT_MAX_ROWS).toBe(10_000);
  });
});

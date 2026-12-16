import { describe, it, expect } from 'vitest';
import { buildIndexNowPayload } from './indexnow.service';

/**
 * IndexNow rejects a submission silently when the shape is wrong — `host` must
 * be a bare hostname, `keyLocation` and every submitted URL must be absolute,
 * and the key must be the one served at `/{key}.txt`. These cases pin that
 * shape so a refactor cannot quietly turn the ping into a no-op that still
 * "succeeds". Neutering the builder (e.g. returning the whole site URL as
 * `host`) turns these red.
 */
describe('buildIndexNowPayload', () => {
  const KEY = 'abc123def456';

  it('uses the bare hostname for host, not the URL', () => {
    const p = buildIndexNowPayload('https://www.umastande.co.za', KEY, [
      'https://www.umastande.co.za/rooms/r1',
    ]);
    expect(p.host).toBe('www.umastande.co.za');
  });

  it('points keyLocation at /{key}.txt on the site', () => {
    const p = buildIndexNowPayload('https://www.umastande.co.za', KEY, ['https://www.umastande.co.za/rooms/r1']);
    expect(p.keyLocation).toBe('https://www.umastande.co.za/abc123def456.txt');
    expect(p.key).toBe(KEY);
  });

  it('tolerates a trailing slash on the site without doubling it', () => {
    const p = buildIndexNowPayload('https://www.umastande.co.za/', KEY, ['https://www.umastande.co.za/rooms/r1']);
    expect(p.keyLocation).toBe('https://www.umastande.co.za/abc123def456.txt');
  });

  it('passes the URL list through unchanged', () => {
    const urls = ['https://www.umastande.co.za/rooms/r1', 'https://www.umastande.co.za/rooms/r2'];
    expect(buildIndexNowPayload('https://www.umastande.co.za', KEY, urls).urlList).toEqual(urls);
  });
});

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * IndexNow — tell Bing, Yandex, Seznam and Naver the instant a URL appears,
 * instead of waiting for them to re-crawl.
 *
 * ⚠️ Google does NOT participate in IndexNow and ignores these pings. It is
 * added with eyes open: in this market Google is almost all of search, so the
 * win here is small. It costs nothing to run and never blocks a publish, which
 * is the only reason it earns its place — the real lever for Google is Search
 * Console re-crawl, which no code can do.
 *
 * ── How it proves ownership
 *
 * IndexNow accepts URLs for a host only if a key file is reachable on that same
 * host. So `INDEXNOW_KEY` must be set on BOTH the API (here, to sign the ping)
 * and the site (Vercel, to SERVE `/{key}.txt` — see frontend/src/server.ts),
 * to the same value. The key is NOT a secret: it is published at that URL by
 * design. Absent on either side, this no-ops — the channel is dormant, not
 * broken, exactly like WhatsApp behind its flag.
 */

const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

/**
 * The submission body IndexNow expects. Pure and exported so the shape can be
 * unit-asserted without a network call — `host` is the bare hostname, not a
 * URL, and `keyLocation`/`urlList` are absolute. Getting any of those wrong is
 * a silent rejection, so the shape is the thing worth pinning in a test.
 */
export function buildIndexNowPayload(site: string, key: string, urls: string[]) {
  const base = site.replace(/\/$/, '');
  const host = new URL(base).hostname;
  return {
    host,
    key,
    keyLocation: `${base}/${key}.txt`,
    urlList: urls,
  };
}

@Injectable()
export class IndexNowService {
  private readonly logger = new Logger(IndexNowService.name);

  constructor(private config: ConfigService) {}

  private get key(): string {
    return (this.config.get<string>('INDEXNOW_KEY') ?? '').trim();
  }

  private get site(): string {
    return (this.config.get<string>('SITE_URL') ?? '').trim();
  }

  /** Dormant until the key is configured and the deployment knows its own site. */
  isEnabled(): boolean {
    return Boolean(this.key && this.site);
  }

  /** Convenience for the one caller that matters: a room that just went live. */
  async submitRoom(roomId: string): Promise<void> {
    const base = this.site.replace(/\/$/, '');
    await this.submit([`${base}/rooms/${roomId}`]);
  }

  /**
   * Submit one or more URLs. Never throws — a search-engine ping must not be
   * able to fail the request that triggered it, so every error is swallowed to
   * a warning. The caller already treats this as fire-and-forget; this is the
   * second belt so a future caller cannot get it wrong either.
   */
  async submit(urls: string[]): Promise<void> {
    if (!this.isEnabled() || urls.length === 0) return;
    try {
      const body = JSON.stringify(buildIndexNowPayload(this.site, this.key, urls));
      const res = await fetch(INDEXNOW_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body,
        signal: AbortSignal.timeout(5000),
      });
      // 200 and 202 are both "accepted"; anything else is logged, not thrown.
      if (res.status !== 200 && res.status !== 202) {
        this.logger.warn(`IndexNow returned ${res.status} for ${urls.length} URL(s)`);
      }
    } catch (err) {
      this.logger.warn(`IndexNow submission failed: ${(err as Error).message}`);
    }
  }
}

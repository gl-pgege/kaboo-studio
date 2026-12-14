import type { Bridge } from './bridge.ts';

/**
 * The preview's access token, renewed through the host page when the studio refuses an expired one. A preview left
 * open longer than its token lasts keeps working: a refused request asks the host for a fresh token and is sent again
 * with it, with no reload and nothing the reader drafted lost. It asks only a host that said it renews tokens, so a
 * page under a host that does not is refused as before rather than left waiting.
 */
export class PreviewToken {
  private retired = new Set<string>();
  private bridge: Bridge | null = null;
  private renews = false;
  private asking: { stale: string; answer: Promise<string | null>; settle: (token: string | null) => void } | null = null;

  current: string;
  private readonly changed: (token: string) => void;

  constructor(current: string, changed: (token: string) => void) {
    this.current = current;
    this.changed = changed;
  }

  /** Listens to the host for its offer to renew and for the tokens it sends. */
  attach(bridge: Bridge): void {
    this.bridge = bridge;
    bridge.onMessage(message => {
      if (message.type === 'renews-token') this.renews = true;
      else if (message.type === 'token') this.receive(message.token);
    });
  }

  /** Puts the current token in place of any it replaced, in a URL or path. */
  rewrite(url: string): string {
    let out = url;
    for (const old of this.retired) out = out.split(`/${old}/`).join(`/${this.current}/`);
    return out;
  }

  /** Whether a refused request used the token in force, so a fresh one may help. */
  uses(url: string): boolean {
    return url.includes(`/${this.current}/`) || url.endsWith(`/${this.current}`);
  }

  /** A fresh token from the host, or null when there is no host that renews them. One request at a time. */
  renew(): Promise<string | null> {
    if (!this.bridge?.embedded() || !this.renews) return Promise.resolve(null);
    if (this.asking?.stale === this.current) return this.asking.answer;
    let settle: (token: string | null) => void = () => undefined;
    const answer = new Promise<string | null>(resolve => (settle = resolve));
    this.asking = { stale: this.current, answer, settle };
    this.bridge.post('token-expired');
    return answer;
  }

  /** The host's answer: a token, or null when it could not get one, which lets the refusal stand. */
  private receive(token: unknown): void {
    if (typeof token !== 'string' || !token) {
      this.asking?.settle(null);
      this.asking = null;
      return;
    }
    if (token !== this.current) {
      this.retired.add(this.current);
      this.current = token;
      this.changed(token);
    }
    this.asking?.settle(token);
    this.asking = null;
  }
}

/** Sends a request refused for an expired token again, once, with a fresh one from the host. */
export function renewingFetch(token: PreviewToken, original: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (input instanceof Request) return original(input, init);
    const url = token.rewrite(typeof input === 'string' ? input : input.href);
    const response = await original(url, init);
    if ((response.status !== 401 && response.status !== 403) || !url.includes('/_studio/') || !token.uses(url)) return response;
    const fresh = await token.renew();
    if (!fresh) return response;
    return original(token.rewrite(url), init);
  };
}

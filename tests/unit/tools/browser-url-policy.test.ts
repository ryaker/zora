/**
 * #298 — Zora's browser visits the public web only.
 */
import { describe, it, expect } from 'vitest';
import { checkUrlStatic, isPrivateAddress, UrlPolicy } from '../../../src/tools/browser/url-policy.js';

const cfg = { blockedDomains: ['evil.example'], allowPrivateHosts: ['nas.lan'] };

describe('browser URL policy', () => {
  it.each([
    'http://localhost:8070/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.5/', 'http://192.168.1.1/',
    'http://172.20.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://100.100.1.1/', 'http://printer.local/',
    'http://router/', 'http://0.0.0.0/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/',
  ])('refuses %s', (url) => {
    expect(checkUrlStatic(url, cfg).allowed).toBe(false);
  });

  it.each(['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'ftp://example.com/'])('refuses scheme %s', (url) => {
    expect(checkUrlStatic(url, cfg).allowed).toBe(false);
  });

  it('refuses blocked domains and their subdomains, and embedded credentials', () => {
    expect(checkUrlStatic('https://www.evil.example/', cfg).allowed).toBe(false);
    expect(checkUrlStatic('https://user:pw@example.com/', cfg).allowed).toBe(false);
  });

  it('allows public sites, inline resources and deliberately allowed private hosts', () => {
    expect(checkUrlStatic('https://example.com/a?b=c', cfg).allowed).toBe(true);
    expect(checkUrlStatic('data:image/png;base64,AAAA', cfg).allowed).toBe(true);
    expect(checkUrlStatic('http://nas.lan/', cfg).allowed).toBe(true);
  });

  it('isPrivateAddress', () => {
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2606:4700::1111')).toBe(false);
    expect(isPrivateAddress('127.5.5.5')).toBe(true);
  });

  it('refuses a public name that resolves to a private address (DNS rebinding)', async () => {
    const policy = new UrlPolicy(cfg, async (host) => (host === 'rebind.example' ? ['127.0.0.1'] : ['93.184.216.34']));
    expect((await policy.check('https://rebind.example/')).allowed).toBe(false);
    expect((await policy.check('https://example.com/')).allowed).toBe(true);
  });
});

describe('policy.toml denied_domains feed the browser blocklist', () => {
  it('normalises policy entries to hosts', async () => {
    const { policyDomainsToHosts } = await import('../../../src/tools/browser/browser-session.js');
    expect(policyDomainsToHosts(['https://*.evil.example', 'bad.example/*', '*', 'http://x.example:8080/a'])).toEqual(['evil.example', 'bad.example', 'x.example']);
  });
});

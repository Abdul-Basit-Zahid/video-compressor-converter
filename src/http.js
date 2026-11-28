// Small HTTP helpers on Node's built-in client: no kept-alive sockets, size limits,
// redirects, and a guard against fetching private network addresses.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024; // 60 MB

const blocked = new net.BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');

// IPv6: only global unicast (2000::/3) is allowed, minus the ranges that can wrap an IPv4 address.
// That leaves out ::1, ::, ::ffff:a.b.c.d (in any spelling), NAT64, link-local and unique-local.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const wrappedV6 = new net.BlockList();
for (const [address, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]) wrappedV6.addSubnet(address, prefix, 'ipv6');

export function isPrivateAddress(ip) {
    if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4');
    if (net.isIPv6(ip)) return !globalV6.check(ip, 'ipv6') || wrappedV6.check(ip, 'ipv6');
    return true; // not an IP address at all
}

const refused = (host) => new Error(`"${host}" points to a private network address, which is not allowed.`);

/**
 * A drop-in `lookup` for http.request. The connection uses the very address that was checked here,
 * so a name can't look public during an earlier check and then connect somewhere private.
 */
export function guardedLookup({ resolve = dns.lookup, isPrivate = isPrivateAddress } = {}) {
    return (hostname, options, callback) => {
        resolve(hostname, { ...options, all: true }, (err, addresses) => {
            if (err) return callback(err);
            if (addresses.some((a) => isPrivate(a.address))) return callback(refused(hostname));
            if (options.all) return callback(null, addresses);
            return callback(null, addresses[0].address, addresses[0].family);
        });
    };
}

/**
 * Rejects URLs that aren't http(s) or that point at private or local network addresses.
 * `resolve` and `isPrivate` are only replaced by tests.
 */
export async function assertPublicUrl(rawUrl, { allowPrivate = false, resolve = dns.lookup, isPrivate = isPrivateAddress } = {}) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error(`"${rawUrl}" is not a valid URL.`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Only http and https links are supported, got "${url.protocol}".`);
    if (allowPrivate) return url;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host)
        ? [host]
        : await new Promise((ok, fail) => resolve(host, { all: true }, (err, list) => (err ? fail(err) : ok(list.map((a) => a.address)))));
    if (addresses.some((a) => isPrivate(a))) throw refused(url.hostname);
    return url;
}

const BUSY_STATUSES = new Set([429, 502, 503, 504]);

/** Like request(), but when the file host says it's busy, waits (as long as it asks, up to 20 s) and tries again. */
export async function requestWithRetry(rawUrl, options = {}, { retries = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    for (let attempt = 0; ; attempt++) {
        const res = await request(rawUrl, options);
        if (!BUSY_STATUSES.has(res.status) || attempt >= retries) return res;
        const asked = Number(res.headers['retry-after']);
        await sleep(Math.min(20_000, asked > 0 ? asked * 1000 : 3000 * (attempt + 1)));
    }
}

/**
 * @returns {Promise<{status:number, ok:boolean, headers:object, body:Buffer, url:string}>}
 */
export function request(rawUrl, { method = 'GET', headers = {}, body, timeoutMs = 120_000, maxBytes = MAX_DOWNLOAD_BYTES, maxRedirects = 5, allowPrivate = false, resolve = dns.lookup, isPrivate = isPrivateAddress } = {}) {
    return (async () => {
        const check = { allowPrivate, resolve, isPrivate };
        const lookup = allowPrivate ? undefined : guardedLookup(check);
        let url = await assertPublicUrl(rawUrl, check);
        for (let hop = 0; ; hop++) {
            const res = await once(url, { method, headers, body, timeoutMs, maxBytes, lookup });
            if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location && method === 'GET') {
                if (hop >= maxRedirects) throw new Error(`Too many redirects for ${rawUrl}.`);
                url = await assertPublicUrl(new URL(res.headers.location, url).toString(), check);
                continue;
            }
            return { ...res, url: url.toString() };
        }
    })();
}

function once(url, { method, headers, body, timeoutMs, maxBytes, lookup }) {
    const lib = url.protocol === 'http:' ? http : https;
    const payload = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    return new Promise((resolve, reject) => {
        const req = lib.request(url, {
            method,
            agent: false,
            lookup,
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; ApifyVideoCompressor/0.1)',
                ...headers,
                ...(payload ? { 'Content-Length': payload.length } : {}),
            },
        }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size > maxBytes) {
                    req.destroy(new Error(`Response is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`));
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => {
                const status = res.statusCode || 0;
                resolve({ status, ok: status >= 200 && status < 300, headers: res.headers, body: Buffer.concat(chunks) });
            });
            res.on('error', reject);
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)} s.`)));
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

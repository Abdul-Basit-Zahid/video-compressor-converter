// Streams a file to disk with a size cap, checking every redirect against private network addresses.

import { createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { assertPublicUrl, guardedLookup } from './http.js';

export const MAX_FILE_BYTES = 500 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 15 * 60_000;

function open(url, signal, lookup) {
    const lib = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
        const req = lib.get(url, { agent: false, signal, lookup, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ApifyVideoCompressor/0.1)' } }, resolve);
        req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error(`The download stalled for ${IDLE_TIMEOUT_MS / 1000} s.`)));
        req.on('error', reject);
    });
}

/** `resolve` is only replaced by tests. @returns {Promise<number>} bytes written to `file` */
export async function downloadToFile(rawUrl, file, { allowPrivate = false, maxBytes = MAX_FILE_BYTES, maxRedirects = 5, resolve: dnsLookup } = {}) {
    const tooBig = () => new Error(`The file is larger than the ${Math.round(maxBytes / 1048576)} MB limit.`);
    const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
    const check = { allowPrivate, resolve: dnsLookup };
    // The connection itself uses the checked lookup, so a name can't turn private after the first check.
    const lookup = allowPrivate ? undefined : guardedLookup({ resolve: dnsLookup });
    let url = await assertPublicUrl(rawUrl, check);
    for (let hop = 0; ; hop++) {
        const res = await open(url, signal, lookup);
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            if (hop >= maxRedirects) throw new Error('Too many redirects.');
            url = await assertPublicUrl(new URL(res.headers.location, url).toString(), check);
            continue;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
            res.destroy();
            throw new Error(`Couldn't download the file (HTTP ${res.statusCode}).`);
        }
        if (Number(res.headers['content-length']) > maxBytes) {
            res.destroy();
            throw tooBig();
        }
        let size = 0;
        const limit = new Transform({
            transform(chunk, _encoding, done) {
                size += chunk.length;
                done(size > maxBytes ? tooBig() : null, chunk);
            },
        });
        await pipeline(res, limit, createWriteStream(file), { signal });
        return size;
    }
}

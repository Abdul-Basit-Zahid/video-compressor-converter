// Links must never reach private or local network addresses.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { downloadToFile } from '../src/download.js';
import { assertPublicUrl, isPrivateAddress, request } from '../src/http.js';

let server;
let port;
let secretHits = 0;

before(async () => {
    server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname === '/to') {
            res.writeHead(302, { location: url.searchParams.get('u') });
            return res.end();
        }
        if (url.pathname === '/secret') secretHits++;
        return res.end(url.pathname === '/secret' ? 'SECRET' : 'ok');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
});
after(() => {
    server.closeAllConnections();
    server.close();
});

/** A pretend name server. */
const names = (table) => (hostname, options, callback) => callback(null, [{ address: table[hostname], family: 4 }]);
/** Lets the test server on 127.0.0.1 play the part of a public website. Every other private address stays private. */
const testServerIsPublic = (ip) => ip !== '127.0.0.1' && isPrivateAddress(ip);

test('private addresses are refused in every spelling', async () => {
    for (const host of [
        '127.0.0.1', '2130706433', '0x7f.1', '0.0.0.0', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.31.255.255', '192.168.1.5',
        '192.0.0.8', '198.18.0.1', '224.0.0.1', '255.255.255.255',
        '[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[0:0:0:0:0:ffff:127.0.0.1]', '[::ffff:169.254.169.254]',
        '[::ffff:10.0.0.1]', '[::ffff:192.168.0.1]', '[::ffff:172.16.0.1]', '[::127.0.0.1]', '[64:ff9b::7f00:1]', '[2002:7f00:1::]',
        '[fc00::1]', '[fd12::1]', '[fe80::1]', '[fe90::1]', '[febf::1]', '[ff02::1]',
    ]) {
        await assert.rejects(assertPublicUrl(`http://${host}/x.jpg`), /private network/, host);
    }
});

test('ordinary public addresses are still allowed', async () => {
    for (const host of ['93.184.215.14', '8.8.8.8', '172.32.0.1', '[2606:4700:4700::1111]', '[2a00:1450:4001:81b::200e]']) {
        await assertPublicUrl(`https://${host}/x.jpg`);
    }
});

test('a disguised address never reaches a server on this machine', async () => {
    secretHits = 0;
    await assert.rejects(request(`http://[::ffff:127.0.0.1]:${port}/secret`), /private network/);
    assert.equal(secretHits, 0);
});

test('a name that turns private between the check and the connection is refused', async () => {
    secretHits = 0;
    let calls = 0;
    const resolve = (hostname, options, callback) => callback(null, [{ address: calls++ === 0 ? '93.184.215.14' : '127.0.0.1', family: 4 }]);
    await assert.rejects(request(`http://rebind.test:${port}/secret`, { resolve }), /private network/);
    assert.equal(calls, 2, 'the connection used the guarded lookup');
    assert.equal(secretHits, 0);
});

test('redirects to private addresses are refused, and redirects to public ones still work', async () => {
    secretHits = 0;
    const options = { resolve: names({ 'site.test': '127.0.0.1', 'inside.test': '10.0.0.1' }), isPrivate: testServerIsPublic };
    const from = (target) => `http://site.test:${port}/to?u=${encodeURIComponent(target)}`;
    for (const target of [
        `http://[::ffff:127.0.0.1]:${port}/secret`, `http://127.0.0.2:${port}/secret`, 'http://169.254.169.254/latest/meta-data/', `http://inside.test:${port}/secret`,
    ]) {
        await assert.rejects(request(from(target), options), /private network/, target);
    }
    assert.equal(secretHits, 0);
    const allowed = await request(from(`http://site.test:${port}/picture`), options);
    assert.deepEqual([allowed.status, allowed.body.toString()], [200, 'ok']);
});

test('the video download is guarded when it connects, too', async () => {
    secretHits = 0;
    const file = path.join(os.tmpdir(), `guard-${process.pid}.bin`);
    await assert.rejects(downloadToFile(`http://[::ffff:127.0.0.1]:${port}/secret`, file), /private network/);
    let calls = 0;
    const resolve = (hostname, options, callback) => callback(null, [{ address: calls++ === 0 ? '93.184.215.14' : '127.0.0.1', family: 4 }]);
    await assert.rejects(downloadToFile(`http://rebind.test:${port}/secret`, file, { resolve }), /private network/);
    assert.equal(calls, 2, 'the connection used the guarded lookup');
    assert.equal(secretHits, 0);
});

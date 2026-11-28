// Real FFmpeg runs on small generated clips, plus whole-Actor billing and restart checks.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { downloadToFile } from '../src/download.js';
import { billableMinutes, bitrateForTarget, convert, detectContainer, inspect, isHd, outputSize, trimRange } from '../src/media.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-'));
const at = (name) => path.join(dir, name);
const make = (name, args) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args, at(name)]);
const picture = (size, seconds) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=${seconds}`];
const tone = (seconds) => ['-f', 'lavfi', '-i', `sine=frequency=500:duration=${seconds}`];

let server;
let base;
before(async () => {
    make('wide.mp4', [...picture('854x480', 4), ...tone(4), '-c:v', 'libx264', '-b:v', '2500k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
    make('hd.mov', [...picture('1280x720', 2), '-c:v', 'libx264', '-b:v', '3000k', '-pix_fmt', 'yuv420p']);
    make('tiny.mp4', [...picture('160x120', 2), '-c:v', 'libx264', '-crf', '45', '-pix_fmt', 'yuv420p']);
    make('sound.wav', [...tone(3)]);
    make('rotated-source.mp4', [...picture('640x360', 1), '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-display_rotation', '90', '-i', at('rotated-source.mp4'), '-c', 'copy', at('rotated.mp4')]);
    fs.writeFileSync(at('page.html'), '<!doctype html><title>x</title>');
    fs.writeFileSync(at('list.m3u8'), '#EXTM3U\n#EXTINF:10,\nfile:///etc/passwd\n');
    fs.writeFileSync(at('list.txt'), "ffconcat version 1.0\nfile 'wide.mp4'\n");
    server = http.createServer((req, res) => {
        const file = at(decodeURIComponent(req.url.slice(1)));
        if (req.url === '/redirect') { res.writeHead(302, { Location: '/wide.mp4' }); return res.end(); }
        if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200);
        return fs.createReadStream(file).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

const options = (info, extra = {}) => ({ task: 'compress', outputFormat: 'mp4', quality: 'balanced', targetSizeMb: 0, size: outputSize(info.width || 2, info.height || 2, 720), range: trimRange(info.duration), removeAudio: false, threads: 2, workDir: dir, ...extra });

test('sizes, minutes, trimming and bitrates', () => {
    assert.deepEqual(outputSize(3840, 2160, 720), { width: 1280, height: 720 });
    assert.deepEqual(outputSize(2160, 3840, 0), { width: 1080, height: 1920 }, 'portrait, capped at 1080');
    assert.deepEqual(outputSize(640, 360, 1080), { width: 640, height: 360 }, 'never enlarged');
    assert.deepEqual(outputSize(4000, 500, 0), { width: 1920, height: 240 }, 'very wide is capped by the long side');
    assert.equal(isHd({ width: 854, height: 480 }), false);
    assert.equal(isHd({ width: 1280, height: 720 }), true);
    assert.equal(isHd(null), false);
    assert.deepEqual([billableMinutes(1), billableMinutes(60), billableMinutes(60.4), billableMinutes(61), billableMinutes(600)], [1, 1, 1, 2, 10]);
    assert.deepEqual(trimRange(10, 2, 5), { from: 2, length: 3, trimmed: true });
    assert.equal(trimRange(10).trimmed, false);
    assert.throws(() => trimRange(10, 20), /past the end/);
    assert.throws(() => trimRange(10, 5, 3), /after the start/);
    assert.ok(bitrateForTarget(1, 8, 128) > 800);
});

test('files are recognised from their first bytes; pages and playlists are refused', async () => {
    assert.equal(detectContainer(fs.readFileSync(at('wide.mp4')).subarray(0, 512)), 'mov');
    assert.equal(detectContainer(fs.readFileSync(at('sound.wav')).subarray(0, 512)), 'wav');
    await assert.rejects(inspect(at('page.html')), /web page/);
    await assert.rejects(inspect(at('list.m3u8')), /Playlist files/);
    await assert.rejects(inspect(at('list.txt')), /Playlist files/);
    fs.writeFileSync(at('junk.bin'), Buffer.alloc(2000, 7));
    await assert.rejects(inspect(at('junk.bin')), /not a video or audio format/);
});

test('a phone video marked as rotated is treated as portrait', async () => {
    const info = await inspect(at('rotated.mp4'));
    assert.deepEqual([info.width, info.height], [360, 640]);
});

test('compress makes a smaller, playable MP4', async () => {
    const info = await inspect(at('wide.mp4'));
    const { bytes } = await convert(at('wide.mp4'), at('out.mp4'), info, options(info, { size: outputSize(info.width, info.height, 360) }));
    assert.ok(bytes < fs.statSync(at('wide.mp4')).size);
    const result = await inspect(at('out.mp4'));
    assert.equal(result.height, 360);
    assert.equal(result.hasAudio, true);
    assert.ok(Math.abs(result.duration - 4) < 0.3);
});

test('a target size is respected', async () => {
    const info = await inspect(at('wide.mp4'));
    const { bytes } = await convert(at('wide.mp4'), at('target.mp4'), info, options(info, { targetSizeMb: 0.4 }));
    assert.ok(bytes <= 0.4 * 1048576, `${bytes} bytes`);
    assert.ok(bytes > 0.2 * 1048576, 'and uses most of the allowance');
    await assert.rejects(convert(at('wide.mp4'), at('no.mp4'), info, options(info, { targetSizeMb: 0.05 })), /too small/);
});

test('WebM, trimming, removing sound and MP3 all work', async () => {
    const info = await inspect(at('wide.mp4'));
    await convert(at('wide.mp4'), at('out.webm'), info, options(info, { task: 'convert', outputFormat: 'webm', range: trimRange(info.duration, 1, 3), removeAudio: true }));
    const webm = await inspect(at('out.webm'));
    assert.equal(webm.format, 'matroska');
    const codec = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', at('out.webm')]).toString().trim();
    assert.equal(codec, 'vp8');
    await convert(at('wide.mp4'), at('target.webm'), info, options(info, { outputFormat: 'webm', targetSizeMb: 0.4 }));
    assert.ok(fs.statSync(at('target.webm')).size <= 0.4 * 1048576, 'a WebM target size is respected');
    assert.equal(webm.hasAudio, false);
    assert.ok(Math.abs(webm.duration - 2) < 0.3, String(webm.duration));
    await convert(at('wide.mp4'), at('out.mp3'), info, options(info, { task: 'mp3', outputFormat: 'mp3' }));
    const mp3 = await inspect(at('out.mp3'));
    assert.equal(mp3.format, 'mp3');
    assert.equal(mp3.hasVideo, false);
});

test('private addresses and oversize downloads are refused', async () => {
    await assert.rejects(downloadToFile(`${base}/wide.mp4`, at('d.bin')), /private network/);
    await assert.rejects(downloadToFile(`${base}/wide.mp4`, at('d.bin'), { allowPrivate: true, maxBytes: 1000 }), /larger than/);
    await assert.rejects(downloadToFile(`${base}/missing.mp4`, at('d.bin'), { allowPrivate: true }), /HTTP 404/);
    const bytes = await downloadToFile(`${base}/redirect`, at('d.bin'), { allowPrivate: true });
    assert.equal(bytes, fs.statSync(at('wide.mp4')).size);
});

function runActor(storage, input) {
    const inputDir = path.join(storage, 'key_value_stores', 'default');
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(path.join(inputDir, 'INPUT.json'), JSON.stringify(input));
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [MAIN], { env: { ...process.env, CRAWLEE_STORAGE_DIR: storage, CRAWLEE_PURGE_ON_START: '0', VIDEO_TEST_ALLOW_PRIVATE: '1', ACTOR_TEST_PAY_PER_EVENT: 'true', ACTOR_USE_CHARGING_LOG_DATASET: 'true' } });
        let log = '';
        child.stdout.on('data', (d) => { log += d; });
        child.stderr.on('data', (d) => { log += d; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, log }));
    });
}
function readItems(storage, name) {
    const folder = path.join(storage, 'datasets', name);
    if (!fs.existsSync(folder)) return [];
    return fs.readdirSync(folder).filter((f) => /^\d+\.json$/.test(f)).sort().map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8')));
}
const units = (storage, event) => readItems(storage, 'charging_log').filter((e) => e.eventName === event).reduce((sum, e) => sum + e.chargedCount, 0);

test('the whole Actor: only real results are charged, and a restart charges nothing twice', async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'video-run-'));
    const hd = `${base}/hd.mov`;
    const tiny = `${base}/tiny.mp4`;
    const bad = `${base}/list.m3u8`;
    try {
        const first = await runActor(storage, { videoUrls: ['sample', tiny, bad], maxResolution: '720', quality: 'high' });
        assert.equal(first.code, 0, first.log);
        const rows = readItems(storage, 'default');
        assert.deepEqual(rows.map((r) => r.status), ['done', 'not-smaller', 'failed'], JSON.stringify(rows));
        assert.equal(units(storage, 'hd-minute'), 1, 'the HD sample: one HD minute');
        assert.equal(units(storage, 'sd-minute'), 0, 'not-smaller and failed are free');

        const second = await runActor(storage, { videoUrls: ['sample', tiny, bad, hd], maxResolution: '480', quality: 'high' });
        assert.equal(second.code, 0, second.log);
        assert.match(second.log, /Resuming: 3 video\(s\)/);
        assert.equal(units(storage, 'hd-minute'), 1);
        assert.equal(units(storage, 'sd-minute'), 1, 'only the added video, at SD because it was shrunk to 480p');
        assert.equal(readItems(storage, 'default').length, 4);
    } finally {
        fs.rmSync(storage, { recursive: true, force: true });
    }
});

test('a compress result that is not smaller is free, also with a target size or trimming', async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'video-fair-'));
    try {
        for (const [n, extra] of [{ targetSizeMb: 5 }, { startSeconds: 0, endSeconds: 1, quality: 'high' }].entries()) {
            const own = path.join(storage, String(n));
            const run = await runActor(own, { videoUrls: [`${base}/tiny.mp4`], ...extra });
            assert.equal(run.code, 0, run.log);
            const [row] = readItems(own, 'default');
            assert.equal(row.status, 'not-smaller', JSON.stringify(row));
            assert.equal(units(own, 'sd-minute') + units(own, 'hd-minute'), 0, JSON.stringify(extra));
        }
    } finally {
        fs.rmSync(storage, { recursive: true, force: true });
    }
});

// The cost controls: frame rate, picture size for a target file size, and the sound (no AAC is ever encoded).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { audioPlan, checkLimits, convert, inspect, isHdJob, outputFps, outputSize, planPicture, trimRange } from '../src/media.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-'));
const at = (name) => path.join(dir, name);
const make = (name, args) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args, at(name)]);
const stream = (file, kind, entry) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', `${kind}:0`, '-show_entries', `stream=${entry}`, '-of', 'csv=p=0', at(file)]).toString().trim();
const soundData = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', at(file), '-map', '0:a:0', '-c', 'copy', '-f', 'adts', '-'], { maxBuffer: 16 * 1024 * 1024 });

before(() => {
    const picture = ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60:duration=3'];
    const tone = ['-f', 'lavfi', '-i', 'sine=frequency=500:duration=3'];
    make('fast.mp4', [...picture, ...tone, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-shortest']);
    make('opus.mkv', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=3', ...tone, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-shortest']);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const options = (info, extra = {}) => ({ task: 'compress', outputFormat: 'mp4', quality: 'balanced', targetSizeMb: 0, size: outputSize(info.width, info.height, 720), range: trimRange(info.duration), removeAudio: false, threads: 2, ...extra });

test('frame rates above 30 are brought down', () => {
    for (const keep of [undefined, 23.976, 24, 25, 29.97, 30, 31]) assert.equal(outputFps(keep), undefined, String(keep));
    assert.equal(outputFps(60), 30);
    assert.equal(outputFps(60000 / 1001), 29.97);
    assert.equal(outputFps(50), 25);
    assert.equal(outputFps(48), 24);
    assert.equal(outputFps(120), 30);
    assert.equal(outputFps(36), 30);
});

test('the sound plan never encodes AAC', () => {
    const info = (extra) => ({ hasAudio: true, audioCodec: 'aac', audioChannels: 2, audioKbps: 128, ...extra });
    const mp4 = { outputFormat: 'mp4' };
    assert.equal(audioPlan(info(), mp4).mode, 'copy');
    for (const other of [{ audioCodec: 'opus' }, { audioCodec: 'pcm_s16le' }, { audioChannels: 6 }, { audioKbps: 320 }, { audioKbps: undefined }]) {
        assert.equal(audioPlan(info(other), mp4).mode, 'mp3', JSON.stringify(other));
    }
    assert.equal(audioPlan(info({ audioKbps: 192 }), { ...mp4, targetSizeMb: 5 }).mode, 'mp3', 'big sound would eat a target size');
    assert.equal(audioPlan(info(), { outputFormat: 'webm' }).mode, 'opus');
    assert.equal(audioPlan(info(), { ...mp4, removeAudio: true }).mode, 'none');
    const source = fs.readFileSync(new URL('../src/media.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /'aac' ?[:,\]]|-c:a', 'aac'|libfdk/, 'no AAC encoder is named');
});

test('a small target size gets a smaller picture; a generous one keeps it', () => {
    const info = { width: 1920, height: 1080, fps: 30, hasAudio: true, audioCodec: 'aac', audioKbps: 128, duration: 60 };
    const plan = (targetSizeMb) => planPicture(info, { task: 'compress', outputFormat: 'mp4', targetSizeMb, size: { width: 1920, height: 1080 }, range: trimRange(60), removeAudio: false });
    assert.deepEqual(plan(80).size, { width: 1920, height: 1080 });
    assert.deepEqual(plan(25).size, { width: 1920, height: 1080 });
    assert.deepEqual(plan(20).size, { width: 1280, height: 720 });
    assert.deepEqual(plan(10).size, { width: 854, height: 480 });
    assert.deepEqual(plan(3).size, { width: 640, height: 360 });
    assert.deepEqual(plan(0).size, { width: 1920, height: 1080 });
});

test('a 60 fps video comes out at 30 fps with its original AAC sound untouched', async () => {
    const info = await inspect(at('fast.mp4'));
    assert.ok(Math.abs(info.fps - 60) < 0.1);
    const base = options(info);
    await convert(at('fast.mp4'), at('fast-out.mp4'), info, { ...base, ...planPicture(info, base) });
    assert.equal(stream('fast-out.mp4', 'v', 'avg_frame_rate'), '30/1');
    assert.equal(stream('fast-out.mp4', 'a', 'codec_name'), 'aac');
    assert.ok(soundData('fast-out.mp4').equals(soundData('fast.mp4')), 'the sound packets are the same');
});

test('other sound becomes MP3 in MP4, also with a target size', async () => {
    const info = await inspect(at('opus.mkv'));
    await convert(at('opus.mkv'), at('opus-out.mp4'), info, options(info));
    assert.equal(stream('opus-out.mp4', 'a', 'codec_name'), 'mp3');
    const base = options(info, { targetSizeMb: 0.3 });
    const { bytes } = await convert(at('opus.mkv'), at('opus-target.mp4'), info, { ...base, ...planPicture(info, base) });
    assert.ok(bytes <= 0.3 * 1048576, `${bytes} bytes`);
    assert.equal(stream('opus-target.mp4', 'a', 'codec_name'), 'mp3');
});

test('large inputs are billed as HD, and inputs that cost too much are refused', () => {
    const video = (width, height, fps = 30) => ({ width, height, fps });
    const small = { width: 854, height: 480 };
    assert.equal(isHdJob(video(1920, 1080, 60), small), false);
    assert.equal(isHdJob(video(1080, 1920), small), false, 'upright 1080p');
    assert.equal(isHdJob(video(2560, 1440), small), true);
    assert.equal(isHdJob(video(3840, 2160), small), true);
    assert.equal(isHdJob(video(3840, 2160), null), false, 'MP3 never reads the picture');
    assert.equal(isHdJob(video(640, 360), { width: 1280, height: 720 }), true);
    for (const ok of [video(3840, 2160, 60), video(2160, 3840, 59.94), video(4096, 2160, 60), video(1920, 1080, 240), { width: 3840, height: 2160 }]) checkLimits(ok, 'mp4');
    for (const heavy of [video(7680, 4320, 24), video(3840, 2160, 120)]) assert.throws(() => checkLimits(heavy, 'mp4'), /too heavy/);
    checkLimits(video(1920, 1080, 60), 'webm');
    for (const big of [video(3840, 2160, 30), video(2560, 1440, 30), video(1920, 1080, 120)]) assert.throws(() => checkLimits(big, 'webm'), /choose MP4/);
    checkLimits(video(7680, 4320, 60), 'mp3');
});

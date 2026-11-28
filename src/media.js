// Everything that runs FFmpeg: recognising the file, reading its details and converting it.
//
// Safety: a file is only opened with a demuxer chosen from its first bytes. Playlist formats (HLS,
// DASH, concat lists) are never used, because they can make FFmpeg read other files or web addresses.

import { spawn } from 'node:child_process';
import { open, stat, rm } from 'node:fs/promises';

export const MAX_DURATION_SECONDS = 60 * 60;
export const MAX_SHORT_SIDE = 1080;
export const MAX_FPS = 30;
/** Below this many bits per pixel per frame a picture looks blocky, so a smaller picture looks better. */
const MIN_BITS_PER_PIXEL = 0.045;
const STEPS = [1080, 720, 480, 360];
const MP3_KBPS = 128;

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

/** @returns {string|null} The FFmpeg demuxer for these first bytes, or null for anything else. */
export function detectContainer(head) {
    const ascii = (from, to) => head.subarray(from, to).toString('latin1');
    if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(ascii(4, 8))) return 'mov';
    if (head.length > 3 && head.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') return 'avi';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
    if (ascii(0, 3) === 'FLV') return 'flv';
    if (ascii(0, 4) === 'OggS') return 'ogg';
    if (ascii(0, 4) === 'fLaC') return 'flac';
    if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(head[1]))) return 'mp3';
    if (head.length > 3 && head.readUInt32BE(0) === 0x000001ba) return 'mpeg';
    if (head.length > 376 && head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47) return 'mpegts';
    if (ascii(0, 4) === 'GIF8') return 'gif';
    return null;
}

export async function readHead(file, bytes = 512) {
    const handle = await open(file, 'r');
    try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

function run(command, args, { timeoutMs }) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { windowsHide: true });
        let out = '';
        let errors = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { errors = (errors + d).slice(-4000); });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            if (code === 0) resolve(out);
            else reject(new Error(signal ? 'Processing took too long and was stopped.' : (errors.trim().split('\n').slice(-3).join(' ') || `FFmpeg stopped with code ${code}.`)));
        });
    });
}

const input = (file, format) => ['-protocol_whitelist', 'file', '-f', format, '-i', file];

/** Recognises the file and returns what matters about it. */
export async function inspect(file) {
    const head = await readHead(file);
    const format = detectContainer(head);
    if (!format) {
        const start = head.toString('utf8').trimStart().slice(0, 200).toLowerCase();
        if (start.startsWith('#extm3u') || start.startsWith('ffconcat') || start.includes('<mpd')) throw new Error('Playlist files (HLS, DASH) are not supported. Use a direct link to a video or audio file.');
        if (start.startsWith('<')) throw new Error('The link returned a web page, not a video. Use a direct link to the video file; video site pages such as YouTube are not supported.');
        throw new Error('This is not a video or audio format the Actor can read (MP4, MOV, MKV, WebM, AVI, FLV, MPEG, TS, MP3, WAV, OGG, FLAC, GIF).');
    }
    let data;
    try {
        data = JSON.parse(await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...input(file, format)], { timeoutMs: 60_000 }));
    } catch {
        throw new Error('The file is damaged or could not be read.');
    }
    const video = (data.streams || []).find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
    const audio = (data.streams || []).find((s) => s.codec_type === 'audio');
    if (!video && !audio) throw new Error('The file has no video or audio.');
    const duration = Number(data.format?.duration ?? video?.duration ?? audio?.duration);
    if (!(duration > 0)) throw new Error('The length of the file could not be read.');
    let width = video?.width;
    let height = video?.height;
    const rotation = Math.abs(Number(video?.side_data_list?.find((d) => 'rotation' in d)?.rotation ?? video?.tags?.rotate ?? 0)) % 180;
    if (rotation === 90) [width, height] = [height, width];
    const [num, den] = String(video?.avg_frame_rate || video?.r_frame_rate || '').split('/').map(Number);
    return {
        format, duration, width, height, hasVideo: Boolean(video), hasAudio: Boolean(audio),
        fps: num > 0 && den > 0 ? num / den : undefined,
        audioCodec: audio?.codec_name,
        audioChannels: audio?.channels,
        audioKbps: Number(audio?.bit_rate) > 0 ? Math.round(Number(audio.bit_rate) / 1000) : undefined,
    };
}

/** The output size: the short side is at most `limit` (and never above 1080), never enlarged, even numbers. */
export function outputSize(width, height, limit) {
    const cap = Math.min(MAX_SHORT_SIDE, limit || MAX_SHORT_SIDE);
    const scale = Math.min(1, cap / Math.min(width, height), 1920 / Math.max(width, height));
    const even = (n) => Math.max(2, Math.round((n * scale) / 2) * 2);
    return { width: even(width), height: even(height) };
}

/** HD when the output's short side is above 480 pixels. */
export const isHd = (size) => Boolean(size) && Math.min(size.width, size.height) > 480;

// What it costs to read a file grows with its pixels per second. These limits come from timing runs on Apify.
const FULL_HD_PIXELS = 1920 * 1080;
const MAX_PIXELS_PER_SECOND = 3840 * 2160 * 60;
const MAX_WEBM_PIXELS_PER_SECOND = FULL_HD_PIXELS * 60;
const SLACK = 1.15; // allows for slightly wider cinema sizes and rounded frame rates

/** Larger than 1080p, such as 1440p or 4K. Reading it is expensive, whatever size comes out. */
export const isLargeInput = (info) => Boolean(info.width) && info.width * info.height > FULL_HD_PIXELS * SLACK;

/** HD when the picture that comes out, or the one that goes in, is large. MP3 jobs never read the picture. */
export const isHdJob = (info, size) => Boolean(size) && (isHd(size) || isLargeInput(info));

/** Refuses, before any work, the inputs that would take too long to process. Refused files aren't charged. */
export function checkLimits(info, outputFormat) {
    if (outputFormat === 'mp3' || !info.width) return;
    const perSecond = info.width * info.height * (info.fps > 0 ? info.fps : 30);
    if (info.width * info.height > 3840 * 2160 * SLACK || perSecond > MAX_PIXELS_PER_SECOND * SLACK) {
        throw new Error('This video is too heavy to process. The most is 4K at 60 frames a second.');
    }
    if (outputFormat === 'webm' && (isLargeInput(info) || perSecond > MAX_WEBM_PIXELS_PER_SECOND * SLACK)) {
        throw new Error('WebM output is for videos up to 1080p at 60 frames a second. For a larger video, choose MP4.');
    }
}

/** One billed unit per started minute of output. */
export const billableMinutes = (seconds) => Math.max(1, Math.ceil((seconds - 0.5) / 60));

/** The part of the file to keep, in seconds. */
export function trimRange(duration, start = 0, end = 0) {
    const from = Math.max(0, Number(start) || 0);
    const to = Number(end) > 0 ? Math.min(Number(end), duration) : duration;
    if (from >= duration) throw new Error(`The start time (${from} s) is past the end of the file (${duration.toFixed(1)} s).`);
    if (to <= from) throw new Error('The end time must be after the start time.');
    return { from, length: to - from, trimmed: from > 0 || to < duration - 0.05 };
}

/** The frame rate to write: videos above 30 frames a second are brought down to 30 or less. */
export function outputFps(fps) {
    if (!(fps > MAX_FPS + 1)) return undefined; // keep the original
    const half = fps / 2;
    return half <= MAX_FPS + 1 && half >= 20 ? Math.round(half * 1000) / 1000 : MAX_FPS;
}

/**
 * What to do with the sound. This Actor never creates AAC itself: in MP4 it keeps an original AAC
 * track as it is, and makes MP3 sound otherwise. WebM gets Opus.
 */
export function audioPlan(info, { outputFormat, removeAudio, targetSizeMb = 0 }) {
    if (!info.hasAudio || removeAudio) return { mode: 'none', kbps: 0 };
    if (outputFormat === 'webm') return { mode: 'opus', kbps: 96 };
    const kbps = info.audioKbps;
    const keep = info.audioCodec === 'aac' && !(info.audioChannels > 2) && kbps > 0 && kbps <= (targetSizeMb > 0 ? MP3_KBPS + 16 : 256);
    return keep ? { mode: 'copy', kbps } : { mode: 'mp3', kbps: MP3_KBPS };
}

/** Video bitrate (kbit/s) that should land just under a target size. */
export function bitrateForTarget(targetMb, seconds, audioKbps) {
    const total = (targetMb * 1024 * 1024 * 8 * 0.93) / seconds / 1000;
    return Math.floor(total - audioKbps);
}

/**
 * The picture to make. With a target size, the picture is made smaller until the file's bitrate is
 * enough for it, which looks better and takes less computing.
 */
export function planPicture(info, { task, outputFormat, targetSizeMb = 0, size, range, removeAudio }) {
    const fps = outputFps(info.fps);
    if (task !== 'compress' || !(targetSizeMb > 0) || !size) return { size, fps };
    const sound = audioPlan(info, { outputFormat, removeAudio, targetSizeMb });
    const bitrate = bitrateForTarget(targetSizeMb, range.length, sound.kbps);
    const rate = fps || Math.min(MAX_FPS, info.fps || MAX_FPS);
    const enough = (s) => (bitrate * 1000) / (s.width * s.height * rate) >= MIN_BITS_PER_PIXEL;
    let picked = size;
    for (const step of STEPS) {
        if (enough(picked)) break;
        if (step < Math.min(picked.width, picked.height)) picked = outputSize(info.width, info.height, step);
    }
    return { size: picked, fps };
}

const CRF = { mp4: { small: 30, balanced: 26, high: 22 }, webm: { small: 20, balanced: 10, high: 6 } };

/** WebM (VP8) needs a bitrate ceiling as well as a quality level. It depends on the picture size. */
export function webmCeiling(size, quality) {
    const short = Math.min(size.width, size.height);
    const base = short <= 360 ? 800 : short <= 480 ? 1200 : short <= 720 ? 2500 : 4500;
    return Math.round(base * { small: 0.6, balanced: 1, high: 1.8 }[quality]);
}

function videoArgs({ outputFormat, size, fps, crf, ceiling, bitrate, threads }) {
    const scale = ['-vf', `${fps ? `fps=${fps},` : ''}scale=${size.width}:${size.height},setsar=1`];
    const rate = bitrate ? ['-b:v', `${bitrate}k`, '-maxrate', `${Math.round(bitrate * 1.3)}k`, '-bufsize', `${bitrate * 2}k`] : null;
    if (outputFormat === 'webm') {
        // VP8, not VP9: on Apify, VP9 took about 11 times the length of the video.
        return [...scale, '-c:v', 'libvpx', ...(rate || ['-crf', String(crf), '-b:v', `${ceiling}k`]), '-deadline', 'good', '-cpu-used', '5', '-pix_fmt', 'yuv420p', '-threads', String(threads)];
    }
    return [...scale, '-c:v', 'libx264', '-preset', 'veryfast', ...(rate || ['-crf', String(crf)]), '-pix_fmt', 'yuv420p', '-threads', String(threads)];
}

function audioArgs({ mode, kbps }) {
    if (mode === 'none') return ['-an'];
    if (mode === 'copy') return ['-c:a', 'copy'];
    return ['-c:a', mode === 'opus' ? 'libopus' : 'libmp3lame', '-b:a', `${kbps}k`, '-ac', '2', '-ar', '48000'];
}

/**
 * Converts one file.
 * @returns {Promise<{ bytes: number }>}
 */
export async function convert(source, target, info, { task, outputFormat, quality, targetSizeMb, size, fps, range, removeAudio, threads }) {
    // Input-side seeking is fast and exact when the video is re-encoded.
    const from = range.from > 0 ? ['-ss', String(range.from)] : [];
    const cut = ['-t', String(range.length)];
    // The first -threads limits the decoder, which otherwise starts one thread per core of the host machine.
    const base = ['-y', '-nostdin', '-hide_banner', '-v', 'error', '-threads', String(threads || 2), ...from, ...input(source, info.format), ...cut, '-sn', '-dn', '-map_metadata', '-1'];
    const timeoutMs = Math.max(10 * 60_000, range.length * 12_000);
    const finish = outputFormat === 'mp4' ? ['-movflags', '+faststart'] : [];

    if (task === 'mp3') {
        await run(FFMPEG, [...base, '-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', target], { timeoutMs });
        return { bytes: (await stat(target)).size };
    }

    const sound = audioPlan(info, { outputFormat, removeAudio, targetSizeMb: task === 'compress' ? targetSizeMb : 0 });
    const streams = ['-map', '0:v:0', ...(sound.mode === 'none' ? [] : ['-map', '0:a:0'])];

    if (task === 'compress' && targetSizeMb > 0) {
        let bitrate = bitrateForTarget(targetSizeMb, range.length, sound.kbps);
        if (bitrate < 60) throw new Error(`${targetSizeMb} MB is too small for ${Math.round(range.length)} s of video. Choose a bigger target, trim the video, or remove the sound.`);
        const limit = targetSizeMb * 1024 * 1024;
        // One pass, so most jobs are encoded once. If the file comes out too big, try again a little lower.
        for (let attempt = 1; attempt <= 3 && bitrate >= 40; attempt++) {
            await run(FFMPEG, [...base, ...streams, ...videoArgs({ outputFormat, size, fps, bitrate, threads }), ...audioArgs(sound), ...finish, target], { timeoutMs });
            const bytes = (await stat(target)).size;
            if (bytes <= limit) return { bytes };
            bitrate = Math.floor(bitrate * (limit / bytes) * 0.92);
        }
        await rm(target, { force: true });
        throw new Error(`The file could not be made to fit in ${targetSizeMb} MB. Try a smaller picture size or a bigger target.`);
    }

    const level = task === 'convert' ? 'high' : quality;
    const ceiling = outputFormat === 'webm' ? webmCeiling(size, level) : undefined;
    await run(FFMPEG, [...base, ...streams, ...videoArgs({ outputFormat, size, fps, crf: CRF[outputFormat][level], ceiling, threads }), ...audioArgs(sound), ...finish, target], { timeoutMs });
    return { bytes: (await stat(target)).size };
}

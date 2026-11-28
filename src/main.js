import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Actor, log } from 'apify';

import { explainAccess, withoutEmpty } from './dataset.js';
import { downloadToFile } from './download.js';
import { MAX_DURATION_SECONDS, billableMinutes, checkLimits, convert, inspect, isHdJob, outputSize, planPicture, trimRange } from './media.js';

// One unit per started minute of output. HD means the output's short side is above 480 pixels, or the input is larger than 1080p.
const EVENT_SD = 'sd-minute';
const EVENT_HD = 'hd-minute';
const SAMPLE = 'sample';
const SAMPLE_PATH = fileURLToPath(new URL('../assets/sample.mp4', import.meta.url));
const TYPES = { mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg' };
const URL_FIELDS = ['videoUrl', 'video_url', 'video', 'mediaUrl', 'fileUrl', 'downloadUrl', 'url'];

await Actor.init();

try {
    const input = (await Actor.getInput()) || {};
    const {
        videoUrls = [], datasetId: datasetIdInput, urlField, payload, task = 'compress', outputFormat: formatInput = 'mp4', quality = 'balanced',
        targetSizeMb = 0, maxResolution = '720', startSeconds = 0, endSeconds = 0, removeAudio = false, maxVideos = 0,
    } = input;
    if (!['compress', 'convert', 'mp3'].includes(task)) throw new Error('"task" must be compress, convert or mp3.');
    if (!['mp4', 'webm'].includes(formatInput)) throw new Error('"outputFormat" must be mp4 or webm.');
    if (!['small', 'balanced', 'high'].includes(quality)) throw new Error('"quality" must be small, balanced or high.');
    const outputFormat = task === 'mp3' ? 'mp3' : formatInput;
    const localTest = !Actor.isAtHome() && process.env.VIDEO_TEST_ALLOW_PRIVATE === '1';

    // ---- Collect links -------------------------------------------------------------
    const urls = videoUrls.map((u) => String(typeof u === 'string' ? u : u?.url || '').trim()).filter(Boolean);
    const datasetId = datasetIdInput || payload?.resource?.defaultDatasetId;
    if (datasetId) {
        const dataset = await Actor.openDataset(datasetId);
        await dataset.forEach(async (item) => {
            const found = (urlField ? [urlField] : URL_FIELDS).map((f) => f.split('/').reduce((o, k) => o?.[k], item)).find((v) => typeof v === 'string' && /^https?:\/\//i.test(v));
            if (found) urls.push(found);
        });
    }
    let jobs = [...new Set(urls)];
    if (maxVideos > 0) jobs = jobs.slice(0, maxVideos);
    if (!jobs.length) throw new Error('No videos to process. Add direct file links in "Video links", or pick a dataset that contains them.');

    // Apify gives one CPU core per 4 GB of memory.
    const memoryMb = Number(process.env.ACTOR_MEMORY_MBYTES) || 4096;
    const threads = Math.max(1, Math.round(memoryMb / 4096) * 2);

    const charging = Actor.getChargingManager();
    const paid = charging.getPricingInfo().isPayPerEvent;
    const canAfford = (event, count) => {
        if (!paid) return true;
        const allowed = charging.calculateMaxEventChargeCountWithinLimit(event);
        return !Number.isFinite(allowed) || allowed >= count;
    };

    const store = await Actor.openKeyValueStore();
    const stats = { done: 0, notSmaller: 0, failed: 0, skippedLimit: 0, sdMinutes: 0, hdMinutes: 0 };
    const COUNTER = { done: 'done', 'not-smaller': 'notSmaller', failed: 'failed' };

    // A restarted or resurrected run starts again from the top: finished videos are neither redone nor charged.
    const progress = (await Actor.getValue('PROGRESS')) || {};
    for (const url of jobs) {
        const earlier = progress[url];
        if (!earlier) continue;
        stats[COUNTER[earlier.status]]++;
        if (earlier.event === EVENT_SD) stats.sdMinutes += earlier.minutes;
        if (earlier.event === EVENT_HD) stats.hdMinutes += earlier.minutes;
    }
    const already = stats.done + stats.notSmaller + stats.failed;
    if (already) log.info(`Resuming: ${already} video(s) were already finished and are skipped.`);
    const remember = async (url, entry) => {
        progress[url] = entry;
        try {
            await Actor.setValue('PROGRESS', progress);
        } catch (err) {
            log.warning(`Couldn't save progress: ${err.message}`);
        }
    };

    for (let n = 1; n <= jobs.length; n++) {
        const url = jobs[n - 1];
        if (progress[url]) continue;
        const record = { inputUrl: url, status: 'failed', task };
        const dir = await mkdtemp(path.join(os.tmpdir(), 'video-'));
        let charged = false;
        try {
            await Actor.setStatusMessage(`Video ${n}/${jobs.length}: downloading...`);
            const source = path.join(dir, 'source');
            let inputBytes;
            if (url.toLowerCase() === SAMPLE) {
                await copyFile(SAMPLE_PATH, source);
                inputBytes = (await readFile(source)).length;
            } else {
                inputBytes = await downloadToFile(url, source, { allowPrivate: localTest });
            }
            const info = await inspect(source);
            if (info.duration > MAX_DURATION_SECONDS) throw new Error(`The file is ${Math.round(info.duration / 60)} minutes long. The limit is ${MAX_DURATION_SECONDS / 60} minutes.`);
            if (task !== 'mp3' && !info.hasVideo) throw new Error('This file has no picture. Use the MP3 task for audio.');
            if (task === 'mp3' && !info.hasAudio) throw new Error('This file has no sound.');
            checkLimits(info, outputFormat);
            const range = trimRange(info.duration, startSeconds, endSeconds);
            const asked = task === 'mp3' ? null : outputSize(info.width, info.height, maxResolution === 'original' ? 0 : Number(maxResolution));
            // Decided before the price check: a picture made smaller to fit a target size may be billed as SD.
            const { size, fps } = planPicture(info, { task, outputFormat, targetSizeMb: Number(targetSizeMb) || 0, size: asked, range, removeAudio });
            const event = isHdJob(info, size) ? EVENT_HD : EVENT_SD;
            const minutes = billableMinutes(range.length);
            Object.assign(record, { inputMB: mb(inputBytes), inputSeconds: round1(info.duration), inputWidth: info.width, inputHeight: info.height });

            if (!canAfford(event, minutes)) {
                Object.assign(record, { status: 'skipped-limit', message: 'Not processed: the run reached your maximum cost. Not charged.' });
                stats.skippedLimit++;
                await Actor.pushData(withoutEmpty(record));
                continue;
            }

            await Actor.setStatusMessage(`Video ${n}/${jobs.length}: converting...`);
            const t0 = Date.now();
            const target = path.join(dir, `out.${outputFormat}`);
            const { bytes } = await convert(source, target, info, { task, outputFormat, quality, targetSizeMb: Number(targetSizeMb) || 0, size, fps, range, removeAudio, threads });
            Object.assign(record, { outputSeconds: round1(range.length), outputMB: mb(bytes), outputWidth: size?.width, outputHeight: size?.height, outputFormat, processingSeconds: round1((Date.now() - t0) / 1000) });

            if (task === 'compress' && bytes >= inputBytes) {
                Object.assign(record, { status: 'not-smaller', message: 'The result was not smaller than your file, so it was not saved and you were not charged. Try "small" quality or a smaller picture size.' });
                stats.notSmaller++;
            } else {
                const key = `video-${String(n).padStart(4, '0')}.${outputFormat}`;
                await store.setValue(key, await readFile(target), { contentType: TYPES[outputFormat] });
                await Actor.charge({ eventName: event, count: minutes });
                charged = true;
                // Saved straight after the charge, so a restart can't charge this video again.
                await remember(url, { status: 'done', event, minutes });
                stats.done++;
                stats[event === EVENT_HD ? 'hdMinutes' : 'sdMinutes'] += minutes;
                Object.assign(record, { status: 'done', outputUrl: store.getPublicUrl(key), outputKey: key, savedPercent: bytes < inputBytes ? Math.round((1 - bytes / inputBytes) * 100) : undefined, billedMinutes: minutes, billedAs: event });
            }
        } catch (err) {
            if (charged) throw err;
            record.status = 'failed';
            record.error = String(err.message || err).replaceAll(dir, '').slice(0, 600);
            stats.failed++;
            log.warning(`Video ${n} failed: ${record.error}`);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
        await Actor.pushData(withoutEmpty(record));
        if (record.status !== 'done') await remember(url, { status: record.status });
        await Actor.setStatusMessage(`${stats.done} done, ${stats.failed} failed (${n}/${jobs.length})`);
    }

    const summary = { videos: jobs.length, ...stats };
    await Actor.setValue('OUTPUT', summary);
    const message = `Done: ${stats.done} converted, ${stats.notSmaller} not smaller, ${stats.failed} failed${stats.skippedLimit ? `, ${stats.skippedLimit} not processed because of your cost limit` : ''}.`;
    log.info(message);
    if (!stats.done && !stats.notSmaller && stats.failed) await Actor.fail(`${message} See the results for each video's error.`);
    else await Actor.exit(message);
} catch (caught) {
    const err = explainAccess(caught);
    log.error(err.message);
    await Actor.fail(err.message);
}

function mb(bytes) {
    return Math.round((bytes / 1048576) * 100) / 100;
}

function round1(x) {
    return Math.round(x * 10) / 10;
}

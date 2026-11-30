# Publishing notes: Video Compressor & Converter

Status: **PUBLISHED 28 Nov 2026** (build 0.1.6). https://apify.com/abzalp/video-compressor-converter . Public, so follow the apify-maintain skill before any change. The user said yes after being told the H.264 patent question isn't settled.

## What was changed (28 Nov)
- Above 30 fps is saved at 30 fps or less.
- A target size is reached in one pass (retry only if too big); a small target gets a smaller picture.
- No AAC encoding: in MP4 an original AAC track is copied (stereo, up to 256 kbps), otherwise MP3.
- The FFmpeg decoder is limited to 2 threads.
- HD billing if the output's short side is above 480 **or** the input is larger than 1080p.
- Input at most 4K 60 fps; WebM only for inputs up to 1080p 60 fps. Refused files are free.
- Earlier the same day: security fix for disguised private addresses.

## Build 0.1.6 and priced tests (28 Nov)
- Fixed before publishing: a target-size or trimmed compress result bigger than the original was charged, against the README. Now free. Maximum memory capped at 4 GB. 21 local tests pass.
- Apify with the saved price, all passed: HD sample charged 1 HD minute; resurrected, nothing redone or charged again (Apify adds another start fee); SD sample charged 1 SD minute; $0.05 limit with two HD videos charged 1 and skipped 1 free; a 3-video run stopped after 2 and resurrected ended with 3 results and 3 HD charges.

## Tests
- 20 local tests pass (real FFmpeg).
- Apify, build 0.1.5: untouched example passes with no schema problems; 4K shrunk to 480p marked `hd-minute`; 4K to WebM refused and free. Disguised link refused on 0.1.3.
- Billing and restart: local only until a price is saved.

## Apify cost (4 GB; generated 6 s clips with grain; processing time only, $0.20 per compute unit)
| Input and job (measured on build 0.1.4) | Per video minute |
|---|---|
| 1080p30 H.264 to 720p / 480p / 720p WebM | $0.0033 / $0.0038 / $0.0042 |
| 1080p30 H.264 to 1080p target size | $0.0056 |
| 4K30 HEVC 10-bit to 1080p | $0.0113 |
| 4K60 HEVC 10-bit to 720p or 480p | $0.0138 to $0.0142 (one run $0.0240) |
| 4K60 HEVC 10-bit to 1080p target size | $0.0151 |
| 4K60 HEVC to 720p WebM (now refused) | $0.0522 |

Not measured: real camera footage, long videos, 1080p HEVC or 1080p60 inputs on Apify. Timings on Apify varied from run to run.

## Saved price (pay per event, platform usage included)
| Event | Title | Price | You keep before costs |
|---|---|---|---|
| `hd-minute` (primary) | HD minute | $0.03 | $0.024 |
| `sd-minute` | SD minute | $0.01 | $0.008 |
| `apify-actor-start` | Actor Start | $0.00005 | |

Minimum run limit $0.05. The automatic Result charge is removed. Integration auto-fill saved.

Main rival gazidev/media-converter, read 28 Nov: SD $0.008, 720p $0.025, 1080p $0.05, 4K/1440p $0.20; its page announces a December 2026 change to $0.01 / $0.04 / $0.08 / $0.25, billed by the larger of source and output. 40 users in 30 days. **Correction:** an earlier note compared 1080p costs with its $0.025, which is its 720p price.

## Patents (not legal advice, not settled)
- AAC: Via LA's FAQ says the licence is needed by makers of end-user encoder or decoder products; online services aren't addressed. The Actor no longer encodes AAC. It still decodes it.
- H.264: Via LA's posted rate for encoder/decoder products is $0 for the first 100,000 units a year, and $0 for title-by-title video of 12 minutes or less; its paid streaming tiers name streaming and TV services. How a conversion service counts isn't stated, and a $0 rate isn't the same as having signed a licence. The Actor still encodes H.264.

## After publishing
28 Nov, user approved: titles changed from "HD/SD video minute" to "HD/SD minute" because the Console showed "HD videos minute". Amounts and minimum unchanged (checked by API); applied immediately. Right after saving, the Console header read "1,000 HD minute" and the public .md page still read "hd video minutes" (possibly cached).

Watch run costs against earnings (especially 4K inputs), Issues, and the daily test.


## 30 November 2026: listing text correction

- Listing text corrected: there is no CRF setting (choose a quality level or a target size). The tool itself is unchanged. Removed the badge header and the link to the switched-off YouTube Transcript tool.

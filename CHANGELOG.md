# Changelog

## 1 Dec 2026

- Added a credit and licence note for FFmpeg to the instructions. The way the tool works is unchanged.
- Added a description of the files a run saves, so they are labelled on Apify. The way the tool works is unchanged.

## Listing correction (30 November 2026)

- Listing text corrected: there is no CRF setting (choose a quality level or a target size). The tool itself is unchanged.

## Faster processing (28 November 2026)

- Videos above 30 frames a second are saved at 30 fps or less.
- A target size is now reached in one pass, and a small target gets a smaller picture.
- In MP4, an original AAC sound track is kept as it is; other sound is saved as MP3.
- Inputs larger than 1080p are billed as HD. The most is 4K at 60 fps, and WebM output is for inputs up to 1080p.
- A compress result that is not smaller is free for every compress job, including target size and trimmed jobs. The most memory is 4 GB.

## Security fix (28 November 2026)

- Links that point to private or local network addresses are now refused however the address is written, on the first link and after redirects. The address is checked again at the moment of connecting.

## 0.1 (first version)

- Compress (quality levels or target size), convert to MP4 or WebM, trim, remove sound, and save MP3.
- Charged per started minute of result, HD or SD. Unreadable files and results that aren't smaller are free.
- Restarted or resurrected runs skip finished videos.
- Only direct video and audio files are opened; playlist files, web pages and private network addresses are refused.

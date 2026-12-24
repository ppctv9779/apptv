# HLS Restream

Turn a source stream into an HLS (`.m3u8`) link.

- Pull from an http/https, rtmp, rtsp or srt URL, or push from OBS over RTMP.
- Control panel at `/`, player at `/watch?c=<channel>`, playlist at `/live/<channel>/index.m3u8`.

## Settings
| Variable | Meaning |
| --- | --- |
| `ADMIN_PASSWORD` | Required to use the control panel. |
| `DATA_DIR` | Where channels are saved (`/data`). Mount a volume there to keep them across deploys. |

OBS needs a Railway TCP proxy to port 1935. Only restream content you have the right to share.

## Run locally
Needs Node 22, ffmpeg and [mediamtx](https://github.com/bluenviron/mediamtx): `ADMIN_PASSWORD=... npm start`

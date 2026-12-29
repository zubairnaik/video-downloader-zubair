# Video Downloader — Developed by Zubair

YouTube, Facebook, Instagram aur TikTok ki **public** video link se download karne wali website.
Private ya login wali video download nahi hogi, saaf Roman Urdu error aayega.

## Chalana
- Docker: `docker build -t video-downloader . && docker run -p 3000:3000 video-downloader`
- Bina Docker (yt-dlp + ffmpeg pehle install ho): `node server.js`
- Phir browser mein `http://localhost:3000` kholo.

## Hosting
Render/Railway free par Docker se deploy karo — steps `Video-Downloader-Public-Hosting.md` mein hain.

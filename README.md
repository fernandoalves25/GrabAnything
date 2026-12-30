<div align="center">

# GrabAnything

**Download any video you can play in your browser.**
HLS (`.m3u8`), DASH (`.mpd`), MP4, `blob:` and MediaSource streams, live streams, audio, subtitles and images, with one click from a real Chrome window.

Portable app for Windows. Nothing to install, no account, no telemetry.

[**Download for Windows**](../../releases/latest) · [How it works](#how-it-works) · [Features](#features) · [FAQ](#faq) · [Português](README.pt-BR.md)

![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)
![Platform: Windows 10/11](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4)
![Formats](https://img.shields.io/badge/formats-HLS%20%C2%B7%20DASH%20%C2%B7%20MP4%20%C2%B7%20blob%20%C2%B7%20MSE-7c3aed)
![NSFW friendly](https://img.shields.io/badge/NSFW-friendly-db2777)

<img src="docs/img/demo.gif" alt="Opening the panel on a page with a video and downloading it" width="720">

</div>

---

## Why another video downloader?

Command-line tools like yt-dlp are excellent when a site has an extractor. Browser extensions see a link and stop there. Many sites have neither: the video arrives in pieces, through a `blob:` URL, a MediaSource player, or a request that only works with the cookies and headers of the page you are on.

GrabAnything takes a different route. It opens **a real Chrome window**, watches what the page actually loads while you watch it, and puts a small 📥 button on the page. If it played in the browser, it shows up in the list:

| What the page uses | What GrabAnything does |
|---|---|
| **HLS** playlists (`.m3u8`), including AES-128 | Downloads the pieces in parallel and joins them into one MP4, with every quality to choose from |
| **DASH** manifests (`.mpd`) | Downloads video and audio tracks and merges them, so the file is never silent |
| **MP4, WebM, MKV** | Multi-connection download with resume after a crash or a reboot |
| **MediaSource / `blob:`** players with no link at all | Records what the player receives and rebuilds it in order |
| **Live streams** (WebRTC) | Records while it plays, until you stop |
| **Audio and subtitles** | mp3, m4a, aac, opus, flac · vtt, srt, ass |
| **Images and GIFs** | Every image on the page, the largest version of each, in bulk |

Downloads reuse the exact headers and cookies Chrome sent when the video played, so servers that reject "non-browser" requests still answer.

## Made for the sites other downloaders skip

Tube sites, late-night streams, forums and NSFW galleries are exactly where most tools give up: players with no link, "are you 18?" gates, blurred previews, pop-up mazes and tabs that redirect to ads. GrabAnything was built for them, and it stays discreet.

- **Age gates and pop-ups clicked away** for you, and blurred thumbnails and previews come back sharp.
- **Whole galleries in one click**, at the largest size the site has.
- **Its own browser profile**, apart from your everyday Chrome: nothing in your main history, and incognito tabs are saved and restored too.
- **Sites locked to another country** can open through a proxy, only those sites.
- **And for when someone walks in:** tap a key three times. The browser vanishes, videos pause, and a code editor takes its place, still "typing" as you hit the keys.

<p align="center"><a href="docs/video/panico-en.mp4"><img src="docs/img/panico-3d-en.gif" alt="Animated short: a guy watches a video, the door opens, he slaps the keyboard without looking and the screen turns into a code editor" width="720"></a><br><sub><a href="docs/video/panico-en.mp4">Watch in HD (MP4)</a></sub></p>

## Download

1. Get **`GrabAnything-<version>-windows-x64.zip`** from [Releases](../../releases/latest).
2. Unzip it anywhere (a USB stick works too).
3. Open **`grabanything.exe`**.

It ships with everything it needs. It uses your installed Chrome, or Microsoft Edge, which every Windows has. FFmpeg is downloaded automatically the first time (about 120 MB, the official gyan.dev build, checked against its published SHA-256). Your settings, downloads and browser profile stay in the same folder.

## How it works

1. Open `grabanything.exe`. A Chrome window opens, and an icon appears in the system tray.
2. Go to any page and **press play** on the video.
3. Click the **📥** button in the corner of the page: the video is in the list.
4. Pick a quality, if there are several, and click **Download**.

Files go to the `downloads` folder (you can change it in *Settings*). Have a direct link instead? Paste it into the field at the bottom of the panel.

<p align="center">
  <img src="docs/img/painel.png" alt="The panel listing a captured video" width="420">
  <img src="docs/img/ajustes.png" alt="The settings tab, with plain-language explanations" width="420">
</p>

## Features

**Downloads that survive real life**
- Resume where it stopped, even after closing the app: just download the same video again.
- When a server keeps cutting the connection at the same point, what arrived is closed into a playable *(partial)* video instead of a broken file.
- Clear errors ("403: the link expired, reload the page") instead of "ffmpeg exited with code 1".
- A download queue with a limit, and a clean shutdown that never leaves half-written MP4s.

**A cleaner page**
- Removes "I am 18" banners, cookie walls, newsletter pop-ups and invisible ad layers. Nothing is deleted: turn the option off and they come back.
- Removes the blur some pages put on videos and images.
- If an ad hijacks the tab and erases the original page from history, a banner takes you back to it.

**Tab sessions, built in**
- Save every open tab (incognito ones too) and reopen them later: all, a few, or in a new window. Import backups from session-manager extensions.
- **Lazy tabs:** with 100 tabs open, Chrome starts in seconds. Only the tab you look at loads.

**Panic button** (Windows)
- Tap a key three times, alternate two keys, wiggle the mouse wheel, or slap the keyboard: the browser and the app vanish, videos pause, and pre-loaded work screens take their place. Choose a code editor, a spreadsheet, an email inbox or a dashboard, or your own page. Typing on them keeps "working".
- Bring everything back from the tray icon. If the app is ever killed, hidden windows come back by themselves.
- A practice page shows how fast each attempt was and tunes the gestures to your rhythm.

**Region-locked sites (optional)**
- Add a proxy and only the sites that need it open through it, each with its own cookies. Downloads always use your normal connection.

## FAQ

**Does it download Netflix, Prime Video, Disney+ or Spotify?**
No. Those use DRM: the video arrives encrypted, and the panel says so. GrabAnything is for content your browser plays in the clear.

**Is it safe? Where do my cookies go?**
Nowhere. The browser profile, settings and sessions live in the app folder on your computer. There is no server, no account and no analytics. The panel runs in an isolated, closed Shadow DOM, so the site you are on cannot read it.

**Windows SmartScreen warns about grabanything.exe.**
New apps without a paid code-signing certificate get that warning. Click *More info* → *Run anyway*, or build it yourself from source (below).

**The video is not in the list.**
Press play first: many sites only request the video when it starts. If it still does not appear, let it play a few seconds and reopen the panel. MediaSource players are recorded while they play, so let them play to the end for the full video.

**Can I use my own Chrome profile with my extensions and logins?**
Yes: set `userDataDir` and `profileDirectory` in `settings.json` (see `settings.example.json`). Chrome must be fully closed first.

**Is the interface in English?**
Not yet: the panel is in Brazilian Portuguese for now. Every button has a short explanation on hover, and translations are welcome.

**Mac or Linux?**
The downloader itself is Node.js and runs anywhere (`node download.js`). The tray icon, the launcher and the panic button are Windows-only for now.

## Build from source

Requirements: Node.js 18+, Rust (`cargo`), Chrome or Edge.

```bash
npm install
npm run casca        # builds grabanything.exe (the Windows shell, in Rust)
npm start            # or open grabanything.exe
npm test             # full test suite, including the app running in a headless Chrome
npm run empacotar    # builds the portable zip in dist/
```

Project layout:

```
download.js          browser control, capture, queue
lib/                 downloaders (HLS, DASH, files), panel UI, sessions, proxy, panic
lib/telas/           the panic button work screens
casca/               grabanything.exe: launcher, tray icon and panic window switching (Rust)
scripts/             packaging
test/                unit and end-to-end tests
video/               the panic button animation (Remotion + Three.js): npx remotion render PanicoEN
```

A GitHub Actions workflow builds the zip and attaches it to every release tagged `v*`.

## Contributing

Bug reports with the player type (HLS, DASH, blob…) and the relevant `logs/app.log` lines help the most. Pull requests are welcome; please run `npm test` first.

## License

[MIT](LICENSE). Use it to download content you have the right to download.

<sub>Keywords: video downloader, NSFW video downloader, tube site downloader, gallery downloader, m3u8 downloader, HLS downloader, DASH mpd downloader, blob video downloader, MediaSource recorder, stream recorder, download embedded video, save video from any website, bulk image downloader, Chrome, Windows, portable.</sub>

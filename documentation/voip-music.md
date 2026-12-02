# VoIP Music Streaming

ZysBaileys exposes an optional VoIP adapter and a small music-session manager. The adapter reuses an already-authenticated ZysBaileys socket; it does not create another WhatsApp login.

## Optional runtime requirements

Install the VoIP provider and its WebRTC relay transport:

```bash
npm install @yydz/baileys @roamhq/wrtc
```

Install these command-line tools and make sure they are available on `PATH`:

- **FFmpeg** — decodes direct audio URLs and resolved media streams.
- **yt-dlp** — resolves YouTube URLs and performs YouTube search for plain-text requests.

You can override executable paths with `ffmpegPath`, `ytDlpPath`, or the `FFMPEG_PATH` / `YT_DLP_PATH` environment variables.

The VoIP provider is optional. Applications that do not install it can continue using normal ZysBaileys messaging without loading the VoIP runtime.

## Create a VoIP client

```ts
import makeWASocket, {
  useMultiFileAuthState,
  makeVoipClient,
  VoipMusicSessionManager
} from '@whiskeysockets/baileys'

const { state, saveCreds } = await useMultiFileAuthState('./auth')
const sock = makeWASocket({ auth: state })

sock.ev.on('creds.update', saveCreds)

// Call this only after the existing socket is connected.
const voip = await makeVoipClient(sock, {
  debug: false,
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg'
})

const music = new VoipMusicSessionManager(voip, {
  maxDurationMs: 2 * 60 * 60 * 1000,
  defaultDurationMs: 2 * 60 * 60 * 1000,
  resolver: {
    ytDlpPath: process.env.YT_DLP_PATH || 'yt-dlp',
    timeoutMs: 30_000
  }
})
```

## Start a private or group call

```ts
// Private call
await music.startPrivate('6281234567890')

// Group call
await music.startGroup('120363000000000000@g.us')
```

The manager allows one active call per VoIP client/socket. The default maximum session lifetime is two hours. Configure a shorter or longer limit with `maxDurationMs`.

## Music commands

```ts
// Search YouTube and queue the first matching audio result
await music.enqueue('lofi hip hop radio')

// Resolve a YouTube URL
await music.enqueue('https://www.youtube.com/watch?v=VIDEO_ID')

// Pass a direct HTTP(S) audio URL straight to FFmpeg
await music.enqueue('https://cdn.example.com/music.mp3')

// Replace the current track/queue
await music.play('another song')

// Playback controls
music.skip()
music.queued()
music.nowPlaying()

// End the call and release the session
music.leave()
voip.disconnect()
```

`enqueue()` and `play()` resolve media requests sequentially, so simultaneous chat requests do not reorder the queue while yt-dlp is resolving them.

## Bot command authorization

Authorization belongs in the bot command handler, not in the Baileys transport library. Only let trusted group admins start or end the call. Members can be allowed to enqueue songs while a session is active.

Example command flow (adapt `isAdmin`, `groupJid`, and `reply` to your bot framework):

```ts
if (command === 'startsteammusic') {
  if (!isAdmin) return reply('Admin only.')
  await music.startGroup(groupJid)
  return reply('Music call started.')
}

if (command === 'musicstream') {
  await music.enqueue(args.join(' '))
  return reply('Added to the music queue.')
}

if (command === 'leavecall') {
  if (!isAdmin) return reply('Admin only.')
  music.leave()
  return reply('Call ended.')
}
```

For a private call, call `music.startPrivate(phoneNumber)` instead of `music.startGroup(groupJid)`.

## Compatibility and limitations

- The VoIP adapter uses the optional `@yydz/baileys` provider, which exposes private calls, group calls, and playlist controls. The existing ZysBaileys socket is passed into that provider.
- No second QR scan or separate WhatsApp socket is created by `makeVoipClient()`.
- The upstream provider is a separate Baileys fork. Its compatibility with every ZysBaileys RC14 socket path has **not** been verified by a live call yet. Test private and group calls with a non-critical account before relying on it.
- The provider and WhatsApp Web VoIP internals are experimental and can break after WhatsApp updates.
- Group-call behavior depends on WhatsApp account eligibility, group membership, client versions, and relay connectivity.
- Only one active call is supported per VoIP client. Use separate authenticated sockets if independent simultaneous calls are required.
- The library does not implement your bot's admin/member permission checks; enforce them in your command handler.
- You are responsible for having the rights to stream the audio you select and for complying with WhatsApp's terms and applicable law.

The provider implementation is maintained at [Yudzxml/Baileys](https://github.com/Yudzxml/Baileys). See its repository for provider-specific updates and licensing details.

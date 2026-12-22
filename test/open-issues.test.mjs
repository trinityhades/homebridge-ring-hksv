import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createCryptoLine,
  defaultFfmpegPath,
  generateSrtpOptions,
  RtpSplitter,
} from '@homebridge/camera-utils'
import * as hapModule from '@homebridge/hap-nodejs'
import { setFfmpegPath } from 'ring-client-api/ffmpeg'
import { ReplaySubject, Subject } from 'rxjs'
import { updateHomebridgeConfig } from '../lib/config.js'
import { getFfmpegCapabilities } from '../lib/ffmpeg-capabilities.js'
import { setHap } from '../lib/hap.js'
import {
  getHksvAudioArguments,
  selectHksvVideoCodec,
} from '../lib/hksv-options.js'
import { hksvRecordingQueue } from '../lib/hksv-work-queue.js'
import { createRefreshTokenSaver } from '../lib/ring-platform.js'
import { getReturnAudioSdp, startReturnAudio } from '../lib/return-audio.js'
import { RingMediaIngress } from '../lib/ring-media-ingress.js'

const require = createRequire(import.meta.url),
  hasFfmpeg = Boolean(defaultFfmpegPath && existsSync(defaultFfmpegPath)),
  activeFfmpeg = () => hksvRecordingQueue.getMetrics().activeFfmpegProcesses

async function waitFor(condition, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function returnAudioOptions(audioSplitter, signal, onAudioPacket = () => {}) {
  const { srtpKey, srtpSalt } = generateSrtpOptions()
  return {
    prepareStreamRequest: {
      // Neither address may be used: packets are relayed over loopback
      sourceAddress: '192.0.2.20',
      targetAddress: '192.0.2.30',
      audio: { srtp_key: srtpKey, srtp_salt: srtpSalt },
    },
    startStreamRequest: { audio: { pt: 110, sample_rate: 24, channel: 1 } },
    audioSplitter,
    outgoingAudioSsrc: 1234,
    onAudioPacket,
    label: 'Return Audio (test)',
    signal,
  }
}

test('#13 decrypts push notifications with extra crypto-key parameters', () => {
  const receiverRequire = createRequire(
      createRequire(require.resolve('ring-client-api')).resolve(
        '@eneris/push-receiver',
      ),
    ),
    ece = receiverRequire('http_ece'),
    decrypt = receiverRequire('./utils/decrypt.js').default,
    receiver = crypto.createECDH('prime256v1'),
    sender = crypto.createECDH('prime256v1'),
    authSecret = crypto.randomBytes(16).toString('base64url'),
    salt = crypto.randomBytes(16).toString('base64url'),
    payload = { data: { event: 'ding' } }
  receiver.generateKeys()
  sender.generateKeys()

  const rawData = ece.encrypt(Buffer.from(JSON.stringify(payload)), {
    version: 'aesgcm',
    authSecret,
    dh: receiver.getPublicKey('base64url'),
    privateKey: sender,
    salt,
  })

  assert.deepEqual(
    decrypt(
      {
        rawData,
        appData: [
          {
            key: 'crypto-key',
            value: `dh=${sender.getPublicKey('base64url')}; p256ecdsa=${receiver.getPublicKey('base64url')}`,
          },
          { key: 'encryption', value: `salt=${salt}` },
        ],
      },
      { authSecret, privateKey: receiver.getPrivateKey('base64') },
    ),
    payload,
  )
})

test('#10 describes return audio on loopback', () => {
  const { srtpKey, srtpSalt } = generateSrtpOptions(),
    sdp = getReturnAudioSdp(
      { srtp_key: srtpKey, srtp_salt: srtpSalt },
      { pt: 110, sample_rate: 24, channel: 1 },
      5004,
    )

  assert.match(sdp, /^c=IN IP4 127\.0\.0\.1$/m)
  assert.match(sdp, /^m=audio 5004 RTP\/AVP 110$/m)
  assert.ok(sdp.includes(createCryptoLine({ srtpKey, srtpSalt })))
})

test('#10 relays HomeKit talkback through FFmpeg', { skip: !hasFfmpeg }, async () => {
  const audioSplitter = new RtpSplitter(),
    controller = new AbortController()
  let received = 0
  const options = returnAudioOptions(audioSplitter, controller.signal, () => {
      received++
    }),
    { srtp_key, srtp_salt } = options.prepareStreamRequest.audio
  let homeKit

  try {
    await startReturnAudio(options)
    homeKit = spawn(defaultFfmpegPath, [
      '-loglevel', 'error', '-re',
      '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0',
      '-acodec', 'libopus', '-payload_type', '110', '-f', 'rtp',
      '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
      '-srtp_out_params', Buffer.concat([srtp_key, srtp_salt]).toString('base64'),
      `srtp://127.0.0.1:${await audioSplitter.portPromise}`,
    ])
    homeKit.stdin.on('error', () => {})
    homeKit.stdin.end(Buffer.alloc(24000 * 2 * 15))
    await waitFor(() => received > 0, 15_000, 'talkback audio')
  } finally {
    homeKit?.kill('SIGKILL')
    controller.abort()
    audioSplitter.close()
  }
  await waitFor(() => activeFfmpeg() === 0, 6_000, 'FFmpeg exit')
})

test('#8 stops return audio FFmpeg that is idle or still starting', { skip: !hasFfmpeg }, async () => {
  const splitters = [new RtpSplitter(), new RtpSplitter()],
    starting = new AbortController(),
    idle = new AbortController()

  try {
    const start = startReturnAudio(returnAudioOptions(splitters[0], starting.signal))
    starting.abort()
    await start
    assert.equal(activeFfmpeg(), 0)

    await startReturnAudio(returnAudioOptions(splitters[1], idle.signal))
    assert.equal(activeFfmpeg(), 1)
    idle.abort()
    await waitFor(() => activeFfmpeg() === 0, 6_000, 'FFmpeg exit')
  } finally {
    starting.abort()
    idle.abort()
    splitters.forEach((splitter) => splitter.close())
  }
})

test('#5 #13 skips hardware encoders that are listed but do not work', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ring-hksv-')),
    fakeFfmpeg = path.join(directory, 'ffmpeg')

  try {
    await writeFile(
      fakeFfmpeg,
      `#!/bin/sh
case "$*" in
  *-encoders*) echo " V..... h264_v4l2m2m x"; echo " V..... libx264 x" ;;
  *-hwaccels*) echo "none" ;;
  *) echo "Could not find a valid device" >&2; exit 1 ;;
esac
`,
    )
    await chmod(fakeFfmpeg, 0o755)
    setFfmpegPath(fakeFfmpeg)

    const capabilities = await getFfmpegCapabilities(),
      select = (codec, detected = capabilities) =>
        selectHksvVideoCodec(codec, detected, {})
    assert.equal(select('auto'), 'libx264')
    assert.equal(select('h264_v4l2m2m'), 'libx264')
    assert.equal(select('h264_videotoolbox'), 'libx264')
    assert.equal(select('copy'), 'copy')

    const working = { encoders: new Set(['h264_v4l2m2m']), hwaccels: new Set() },
      undetected = { encoders: new Set(), hwaccels: new Set() }
    assert.equal(select('auto', working), 'h264_v4l2m2m')
    assert.equal(select('h264_v4l2m2m', undetected), 'h264_v4l2m2m')
  } finally {
    setFfmpegPath(undefined)
    await rm(directory, { recursive: true, force: true })
  }
})

test('#5 records audio in the format HomeKit selected', () => {
  setHap(hapModule)
  assert.deepEqual(
    getHksvAudioArguments({
      samplerate: hapModule.AudioRecordingSamplerate.KHZ_32,
      audioChannels: 1,
      bitrate: 64,
    }),
    ['-acodec', 'aac', '-ar', 32000, '-ac', 1, '-b:a', '64k'],
  )
})

test('#11 ignores Ring metadata without hiding other messages', async () => {
  const handled = [],
    session = {
      connection: {
        onCallAnswered: new ReplaySubject(1),
        handleMessage: async (message) => handled.push(message.method),
      },
      onCallEnded: new ReplaySubject(1),
      onAudioRtp: new Subject(),
      onVideoRtp: new Subject(),
      stop() {},
    },
    ingress = new RingMediaIngress(
      { name: 'Test', startLiveCall: async () => session },
      0,
    ),
    lease = await ingress.acquire('test')

  await session.connection.handleMessage({ method: 'timed_metadata' })
  await session.connection.handleMessage({ method: 'sdp' })
  assert.deepEqual(handled, ['sdp'])
  lease.release()
  ingress.shutdown()
})

test('replaces config.json safely and keeps it intact when writing fails', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ring-hksv-')),
    target = path.join(directory, 'real.json'),
    link = path.join(directory, 'config.json'),
    api = { user: { configPath: () => link } }

  try {
    await writeFile(target, 'old', { mode: 0o600 })
    await symlink(target, link)

    assert.equal(updateHomebridgeConfig(api, () => 'new'), true)
    assert.equal(await readFile(link, 'utf8'), 'new')
    assert.equal((await stat(target)).mode & 0o777, 0o600)
    assert.deepEqual((await readdir(directory)).sort(), ['config.json', 'real.json'])

    // Any failure to write the new contents must leave the original alone
    await chmod(directory, 0o500)
    assert.equal(updateHomebridgeConfig(api, () => 'newer'), false)
    assert.equal(await readFile(link, 'utf8'), 'new')
  } finally {
    await chmod(directory, 0o700)
    await rm(directory, { recursive: true, force: true })
  }
})

test('saves every refresh token, including after a failed save', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ring-hksv-')),
    configPath = path.join(directory, 'config.json'),
    platform = 'Homebridge Ring HKSV',
    saved = async () => JSON.parse(await readFile(configPath, 'utf8')).platforms[0]

  try {
    await writeFile(configPath, JSON.stringify({
      platforms: [{ platform, refreshToken: 'original', forceRefreshRingApiSession: true }],
    }))
    const save = createRefreshTokenSaver(
      { user: { configPath: () => configPath } }, 'original', true, '16.0.0',
    )

    save('second')
    assert.equal((await saved()).refreshToken, 'second')
    assert.equal((await saved()).forceRefreshRingApiSession, false)
    save('third')
    assert.equal((await saved()).refreshToken, 'third')

    await chmod(directory, 0o500)
    save('lost')
    await chmod(directory, 0o700)
    save('fourth')
    assert.equal((await saved()).refreshToken, 'fourth')
  } finally {
    await chmod(directory, 0o700)
    await rm(directory, { recursive: true, force: true })
  }
})

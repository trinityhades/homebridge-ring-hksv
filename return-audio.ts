import {
  createCryptoLine,
  defaultFfmpegPath,
  getSsrc,
  reservePorts,
  RtpSplitter,
} from '@homebridge/camera-utils'
import type { PrepareStreamRequest, StartStreamRequest } from 'homebridge'
import { getFfmpegPath } from 'ring-client-api/ffmpeg'
import { logDebug, logError } from 'ring-client-api/util'
import { hksvRecordingQueue } from './hksv-work-queue.ts'
import { ManagedFfmpegProcess } from './managed-ffmpeg-process.ts'

/**
 * Describes the SRTP audio HomeKit sends back to us.
 *
 * Packets are relayed to FFmpeg over IPv4 loopback by RtpSplitter, so the
 * connection address must be loopback too. Some FFmpeg builds bind to exactly
 * this address: a HomeKit address fails to bind ("Can't assign requested
 * address"), and a LAN address binds but never receives the relayed packets.
 */
export function getReturnAudioSdp(
  { srtp_key: srtpKey, srtp_salt: srtpSalt }: PrepareStreamRequest['audio'],
  { pt, sample_rate, channel }: StartStreamRequest['audio'],
  port: number,
) {
  return [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=Talk',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    `m=audio ${port} RTP/AVP ${pt}`,
    'b=AS:24',
    `a=rtpmap:${pt} opus/${sample_rate}000/${channel}`,
    `a=fmtp:${pt} minptime=10;useinbandfec=1`,
    createCryptoLine({ srtpKey, srtpSalt }),
    '',
  ].join('\n')
}

export interface ReturnAudioOptions {
  prepareStreamRequest: PrepareStreamRequest
  startStreamRequest: StartStreamRequest
  /** Receives all HomeKit audio traffic. Owned and closed by the caller. */
  audioSplitter: RtpSplitter
  /** SSRC of the audio we send to HomeKit, used to discard its RTCP. */
  outgoingAudioSsrc: number
  /** Receives the transcoded audio, ready to be sent to Ring. */
  onAudioPacket: (message: Buffer) => void
  label: string
  /** Aborting stops FFmpeg, including while startup is still in progress. */
  signal: AbortSignal
}

/**
 * Transcodes HomeKit talkback audio for Ring. FFmpeg exiting only ends
 * talkback; it never affects the live stream.
 */
export async function startReturnAudio(options: ReturnAudioOptions) {
  const { signal, audioSplitter, outgoingAudioSsrc } = options,
    { audio } = options.startStreamRequest,
    outputSplitter = new RtpSplitter(({ message }) => {
      options.onAudioPacket(message)
      return null
    }),
    closeOutput = () => outputSplitter.close()

  try {
    const [[rtpPort, rtcpPort], outputPort] = await Promise.all([
      reservePorts({ count: 2 }),
      outputSplitter.portPromise,
    ])

    // Nothing below awaits, so an abort can no longer be missed.
    if (signal.aborted) {
      closeOutput()
      return
    }

    const releaseFfmpeg = hksvRecordingQueue.trackFfmpegProcess(),
      ffmpeg = new ManagedFfmpegProcess({
        ffmpegPath: getFfmpegPath() || defaultFfmpegPath,
        ffmpegArgs: [
          '-hide_banner',
          '-protocol_whitelist',
          'pipe,udp,rtp,file,crypto',
          '-f',
          'sdp',
          '-acodec',
          'libopus',
          '-i',
          'pipe:',
          '-map',
          '0:0',
          '-acodec',
          'libopus',
          '-application',
          'lowdelay',
          '-frame_duration',
          '60',
          '-flags',
          '+global_header',
          '-ar',
          '48k',
          '-b:a',
          '48k',
          '-bufsize',
          '192k',
          '-ac',
          '2',
          '-f',
          'rtp',
          `rtp://127.0.0.1:${outputPort}`,
        ],
        exitCallback: () => {
          releaseFfmpeg()
          closeOutput()
        },
        logLabel: options.label,
        logger: { info: logDebug, error: logError },
      })

    signal.addEventListener('abort', () => ffmpeg.stop(), { once: true })

    ffmpeg.writeStdin(
      getReturnAudioSdp(options.prepareStreamRequest.audio, audio, rtpPort),
    )

    // HomeKit multiplexes talkback RTP/RTCP with RTCP for the audio we send it
    audioSplitter.addMessageHandler(({ isRtpMessage, message }) => {
      if (!isRtpMessage && getSsrc(message) === outgoingAudioSsrc) {
        return null
      }

      return { port: isRtpMessage ? rtpPort : rtcpPort }
    })
  } catch (error) {
    closeOutput()
    throw error
  }
}

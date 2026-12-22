import type { RingPlatformConfig } from './config.ts'
import type { CameraRecordingConfiguration } from 'homebridge'
import { logInfo } from 'ring-client-api/util'
import type { FfmpegCapabilities } from './ffmpeg-capabilities.ts'
import { hap } from './hap.ts'
import {
  getLegacyHksvPerformanceMode,
  normalizeMediaConfig,
  type HksvVideoCodec,
} from './media-config.ts'

export type { HksvVideoCodec } from './media-config.ts'

export function getHksvPerformanceMode(config: RingPlatformConfig) {
  return getLegacyHksvPerformanceMode(config)
}

export function getHksvRecordingResolutions(config: RingPlatformConfig) {
  if (normalizeMediaConfig(config).profile === 'lowPower') {
    return [
      [1280, 720, 30],
      [640, 480, 30],
      [640, 360, 30],
      [320, 240, 15],
    ]
  }

  return [
    [1920, 1080, 30],
    [1280, 720, 30],
    [640, 480, 30],
    [320, 240, 15],
  ]
}

export function selectHksvVideoCodec(
  configuredCodec: HksvVideoCodec | undefined,
  capabilities: FfmpegCapabilities | undefined,
  config: RingPlatformConfig,
): HksvVideoCodec {
  const media = normalizeMediaConfig(config)
  const codec = configuredCodec ?? media.recording.codec

  if (codec === 'copy') {
    return codec
  }

  if (codec !== 'auto') {
    // An empty set means detection itself failed, so trust the configuration
    if (!capabilities?.encoders.size || capabilities.encoders.has(codec)) {
      return codec
    }

    logInfo(
      `The configured HKSV codec ${codec} does not work on this system. Using libx264 instead.`,
    )
    return 'libx264'
  }

  if (media.profile === 'lowPower') {
    return 'copy'
  }

  if (capabilities?.encoders.has('h264_v4l2m2m')) {
    return 'h264_v4l2m2m'
  }

  if (capabilities?.encoders.has('h264_videotoolbox')) {
    return 'h264_videotoolbox'
  }

  return 'libx264'
}

/** Encodes recording audio in the format HomeKit selected for this camera. */
export function getHksvAudioArguments(
  audioCodec: CameraRecordingConfiguration['audioCodec'],
) {
  const { AudioRecordingSamplerate } = hap,
    sampleRates: Record<number, number> = {
      [AudioRecordingSamplerate.KHZ_8]: 8000,
      [AudioRecordingSamplerate.KHZ_16]: 16000,
      [AudioRecordingSamplerate.KHZ_24]: 24000,
      [AudioRecordingSamplerate.KHZ_32]: 32000,
      [AudioRecordingSamplerate.KHZ_44_1]: 44100,
      [AudioRecordingSamplerate.KHZ_48]: 48000,
    }

  return [
    '-acodec',
    'aac',
    '-ar',
    sampleRates[audioCodec.samplerate] ?? 48000,
    '-ac',
    audioCodec.audioChannels || 1,
    ...(audioCodec.bitrate ? ['-b:a', `${audioCodec.bitrate}k`] : []),
  ]
}

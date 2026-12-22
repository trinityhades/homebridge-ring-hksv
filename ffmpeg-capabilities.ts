import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getFfmpegPath } from 'ring-client-api/ffmpeg'
import { logDebug } from 'ring-client-api/util'

const execFileAsync = promisify(execFile)

const hardwareEncoders = ['h264_v4l2m2m', 'h264_videotoolbox'],
  probeWidth = 1280,
  probeHeight = 720,
  probeTimeoutMs = 10_000

export interface FfmpegCapabilities {
  /** Encoders FFmpeg offers, without hardware encoders that fail to encode. */
  encoders: Set<string>
  hwaccels: Set<string>
}

let cachedCapabilities: Promise<FfmpegCapabilities> | undefined

function parseNames(output: string) {
  return new Set(
    output
      .split(/\s+/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
}

async function getFfmpegOutput(args: string[]) {
  const ffmpegPath = getFfmpegPath() || 'ffmpeg'

  try {
    const { stdout, stderr } = await execFileAsync(ffmpegPath, args, {
      maxBuffer: 1024 * 1024,
    })

    return `${stdout}\n${stderr}`
  } catch (e: any) {
    return `${e.stdout ?? ''}\n${e.stderr ?? ''}`
  }
}

/**
 * FFmpeg lists every encoder it was compiled with, even when the hardware is
 * missing (h264_v4l2m2m in most containers). Encoding a few frames with the
 * same constraints as a recording is the only reliable check.
 */
async function canEncode(encoder: string) {
  const encoding = execFileAsync(
    getFfmpegPath() || 'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
      '-s', `${probeWidth}x${probeHeight}`, '-r', '30', '-i', 'pipe:0',
      '-vcodec', encoder, '-b:v', '1000k',
      '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-level:v', '3.1',
      ...(encoder === 'h264_videotoolbox'
        ? ['-allow_sw', '1', '-realtime', '1']
        : []),
      '-f', 'null', '-',
    ],
    { timeout: probeTimeoutMs, killSignal: 'SIGKILL' },
  )

  // FFmpeg closes stdin early when the encoder can't be opened
  encoding.child.stdin?.on('error', () => undefined)
  encoding.child.stdin?.end(
    Buffer.alloc((probeWidth * probeHeight * 3) / 2 * 5),
  )

  try {
    await encoding
    return true
  } catch (e: any) {
    logDebug(
      `FFmpeg encoder ${encoder} is not usable: ${String(e.stderr || e.message).trim()}`,
    )
    return false
  }
}

async function loadCapabilities(): Promise<FfmpegCapabilities> {
  const [encodersOutput, hwaccelsOutput] = await Promise.all([
    getFfmpegOutput(['-hide_banner', '-encoders']),
    getFfmpegOutput(['-hide_banner', '-hwaccels']),
  ])

  const encoders = parseNames(encodersOutput)
  await Promise.all(
    hardwareEncoders
      .filter((encoder) => encoders.has(encoder))
      .map(async (encoder) => {
        if (!(await canEncode(encoder))) {
          encoders.delete(encoder)
        }
      }),
  )

  const capabilities = {
    encoders,
    hwaccels: parseNames(hwaccelsOutput),
  }

  logDebug(
    `FFmpeg HKSV capabilities: encoders=${[
      'h264_v4l2m2m',
      'h264_videotoolbox',
      'libx264',
    ]
      .filter((encoder) => capabilities.encoders.has(encoder))
      .join(',') || 'none detected'}`,
  )

  return capabilities
}

export function getFfmpegCapabilities() {
  cachedCapabilities ??= loadCapabilities()
  return cachedCapabilities
}

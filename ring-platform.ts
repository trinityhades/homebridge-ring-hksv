import {
  RingApi,
  RingCamera,
  RingChime,
  RingDevice,
  RingDeviceCategory,
  RingDeviceType,
  RingIntercom,
} from 'ring-client-api'
import { hap } from './hap.ts'
import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge'
import { SecurityPanel } from './security-panel.ts'
import { Chime } from './chime.ts'
import { BrightnessOnly } from './brightness-only.ts'
import { ContactSensor } from './contact-sensor.ts'
import { MotionSensor } from './motion-sensor.ts'
import { Lock } from './lock.ts'
import { SmokeAlarm } from './smoke-alarm.ts'
import { CoAlarm } from './co-alarm.ts'
import { SmokeCoListener } from './smoke-co-listener.ts'
import type { RingPlatformConfig } from './config.ts'
import {
  controlCenterDisplayName,
  debug,
  getPluginVersion,
  getSystemId,
  rotateSystemId,
  updateHomebridgeConfig,
} from './config.ts'
import { Beam } from './beam.ts'
import { MultiLevelSwitch } from './multi-level-switch.ts'
import { Fan } from './fan.ts'
import { Outlet } from './outlet.ts'
import { Switch } from './switch.ts'
import { Camera } from './camera.ts'
import { PanicButtons } from './panic-buttons.ts'
import type { RefreshTokenAuth } from 'ring-client-api/rest-client'
import { logError, logInfo, useLogger } from 'ring-client-api/util'
import type { BaseAccessory } from './base-accessory.ts'
import { FloodFreezeSensor } from './flood-freeze-sensor.ts'
import { FreezeSensor } from './freeze-sensor.ts'
import { TemperatureSensor } from './temperature-sensor.ts'
import { WaterSensor } from './water-sensor.ts'
import { LocationModeSwitch } from './location-mode-switch.ts'
import { Thermostat } from './thermostat.ts'
import { UnknownZWaveSwitchSwitch } from './unknown-zwave-switch.ts'
import { generateMacAddress } from './util.ts'
import { Intercom } from './intercom.ts'
import { Valve } from './valve.ts'
import { normalizeMediaConfig } from './media-config.ts'
import { configureHksvResourceGovernor } from './hksv-work-queue.ts'

type WrappedRefreshToken = {
  rt?: string
  hid?: string
  pnc?: unknown
  [key: string]: unknown
}

const ignoreHiddenDeviceTypes: string[] = [
  RingDeviceType.RingNetAdapter,
  RingDeviceType.ZigbeeAdapter,
  RingDeviceType.CodeVault,
  RingDeviceType.SecurityAccessCode,
  RingDeviceType.ZWaveAdapter,
  RingDeviceType.ZWaveExtender,
  RingDeviceType.BeamsDevice,
  RingDeviceType.PanicButton,
]

export const platformName = 'Homebridge Ring HKSV'
export const pluginName = 'homebridge-ring-hksv'

function getAccessoryClass(
  device: RingDevice,
): (new (...args: any[]) => BaseAccessory<RingDevice>) | null {
  const { deviceType } = device

  if (device.data.status === 'disabled') {
    return null
  }

  switch (deviceType) {
    case RingDeviceType.ContactSensor:
    case RingDeviceType.RetrofitZone:
    case RingDeviceType.TiltSensor:
    case RingDeviceType.GlassbreakSensor:
      return ContactSensor
    case RingDeviceType.MotionSensor:
      return MotionSensor
    case RingDeviceType.FloodFreezeSensor:
      return FloodFreezeSensor
    case RingDeviceType.FreezeSensor:
      return FreezeSensor
    case RingDeviceType.SecurityPanel:
      return SecurityPanel
    case RingDeviceType.BaseStation:
    case RingDeviceType.BaseStationPro:
    case RingDeviceType.Keypad:
      return BrightnessOnly
    case RingDeviceType.SmokeAlarm:
      return SmokeAlarm
    case RingDeviceType.CoAlarm:
      return CoAlarm
    case RingDeviceType.SmokeCoListener:
    case RingDeviceType.KiddeSmokeCoAlarm:
      return SmokeCoListener
    case RingDeviceType.BeamsMotionSensor:
    case RingDeviceType.BeamsSwitch:
    case RingDeviceType.BeamsMultiLevelSwitch:
    case RingDeviceType.BeamsTransformerSwitch:
    case RingDeviceType.BeamsLightGroupSwitch:
      return Beam
    case RingDeviceType.MultiLevelSwitch:
      return device instanceof RingDevice &&
        device.categoryId === RingDeviceCategory.Fans
        ? Fan
        : MultiLevelSwitch
    case RingDeviceType.MultiLevelBulb:
      return MultiLevelSwitch
    case RingDeviceType.Switch:
      return device instanceof RingDevice &&
        device.categoryId === RingDeviceCategory.Outlets
        ? Outlet
        : Switch
    case RingDeviceType.TemperatureSensor:
      return TemperatureSensor
    case RingDeviceType.WaterSensor:
      return WaterSensor
    case RingDeviceType.Thermostat:
      return Thermostat
    case RingDeviceType.WaterValve:
      return Valve
    case RingDeviceType.UnknownZWave:
      return UnknownZWaveSwitchSwitch
  }

  if (/^lock($|\.)/.test(deviceType)) {
    return Lock
  }

  if (deviceType === RingDeviceType.Sensor) {
    // Generic sensor that could be any type of sensor, but should at least have `faulted`
    if (device.name.toLowerCase().includes('motion')) {
      return MotionSensor
    }
    return ContactSensor
  }

  return null
}

function removePushCredentialsFromRefreshToken(
  refreshToken: string,
  removeHardwareId = false,
) {
  try {
    const authConfig = JSON.parse(
      Buffer.from(refreshToken, 'base64').toString('utf8'),
    ) as WrappedRefreshToken

    if (
      !authConfig.rt ||
      (!authConfig.pnc && (!removeHardwareId || !authConfig.hid))
    ) {
      return
    }

    delete authConfig.pnc

    if (removeHardwareId) {
      delete authConfig.hid
    }

    return Buffer.from(JSON.stringify(authConfig)).toString('base64')
  } catch {
    return
  }
}

function updateRefreshTokenInConfig(
  configContents: string,
  oldRefreshToken: string,
  newRefreshToken: string,
  clearRefreshFlags: boolean,
  pluginVersion: string,
) {
  try {
    const homebridgeConfig = JSON.parse(configContents),
      platformConfig = homebridgeConfig.platforms?.find(
        (platform: PlatformConfig) =>
          platform.platform === platformName &&
          platform.refreshToken === oldRefreshToken,
      )

    if (!platformConfig) {
      throw new Error('Ring platform config not found')
    }

    platformConfig.refreshToken = newRefreshToken

    if (clearRefreshFlags) {
      platformConfig.forceRefreshRingPushCredentials = false
      platformConfig.forceRefreshRingApiSession = false
    }

    platformConfig.lastKnownPluginVersion = pluginVersion

    return `${JSON.stringify(homebridgeConfig, null, 4)}\n`
  } catch {
    return configContents.replace(oldRefreshToken, newRefreshToken)
  }
}

/**
 * Tracks which token is currently in config.json, because it is not always the
 * token Ring replaced: push credentials may have been stripped at startup, and
 * an earlier save may have failed.
 */
export function createRefreshTokenSaver(
  api: API,
  configRefreshToken: string | undefined,
  clearRefreshFlags: boolean,
  pluginVersion: string,
) {
  let savedRefreshToken = configRefreshToken

  return (newRefreshToken: string) => {
    const tokenToReplace = savedRefreshToken
    if (!tokenToReplace) {
      return
    }

    const saved = updateHomebridgeConfig(api, (configContents) =>
      updateRefreshTokenInConfig(
        configContents,
        tokenToReplace,
        newRefreshToken,
        clearRefreshFlags,
        pluginVersion,
      ),
    )

    if (saved) {
      savedRefreshToken = newRefreshToken
    }
  }
}

function enableRefreshOnPluginUpdate(
  api: API,
  config: PlatformConfig & RingPlatformConfig & RefreshTokenAuth,
  pluginVersion: string,
) {
  const lastKnownPluginVersion = config.lastKnownPluginVersion

  if (
    !config.refreshToken ||
    pluginVersion === 'unknown' ||
    lastKnownPluginVersion === pluginVersion
  ) {
    return false
  }

  config.forceRefreshRingPushCredentials = true
  config.forceRefreshRingApiSession = true
  config.lastKnownPluginVersion = pluginVersion

  updateHomebridgeConfig(api, (configContents) => {
    try {
      const homebridgeConfig = JSON.parse(configContents),
        platformConfig = homebridgeConfig.platforms?.find(
          (platform: PlatformConfig) =>
            platform.platform === platformName &&
            platform.refreshToken === config.refreshToken,
        )

      if (!platformConfig) {
        throw new Error('Ring platform config not found')
      }

      platformConfig.forceRefreshRingPushCredentials = true
      platformConfig.forceRefreshRingApiSession = true
      platformConfig.lastKnownPluginVersion = pluginVersion

      return `${JSON.stringify(homebridgeConfig, null, 4)}\n`
    } catch {
      return configContents
    }
  })

  return true
}

export class RingPlatform implements DynamicPlatformPlugin {
  private readonly homebridgeAccessories: {
    [uuid: string]: PlatformAccessory
  } = {}
  private readonly pluginVersion = getPluginVersion()

  public log
  public config
  public api

  constructor(
    log: Logging,
    config: PlatformConfig & RingPlatformConfig & RefreshTokenAuth,
    api: API,
  ) {
    this.log = log
    this.config = config
    this.api = api

    if (!config.disableLogs) {
      useLogger({
        logInfo(message) {
          log.info(message)
        },
        logError(message) {
          log.error(message)
        },
      })
    }

    if (!config) {
      logInfo('No configuration found for platform Homebridge Ring HKSV')
      return
    }

    config.cameraStatusPollingSeconds = config.cameraStatusPollingSeconds ?? 20
    config.locationModePollingSeconds = config.locationModePollingSeconds ?? 20

    // Media resources are platform-wide. Configure the singleton once before
    // cameras are constructed; individual cameras must never overwrite it.
    const media = normalizeMediaConfig(config)
    configureHksvResourceGovernor({
      recordingConcurrency: media.recording.maxConcurrentRecordings,
      queueTimeoutMs: 30_000,
    })
    logInfo(
      `Media profile ${media.profile}: recordingConcurrency=${media.recording.maxConcurrentRecordings}, codec=${media.recording.codec}`,
    )

    if (enableRefreshOnPluginUpdate(api, config, this.pluginVersion)) {
      logInfo(
        `Detected plugin update to ${this.pluginVersion}; forcing Ring push credential and API session refresh on this startup`,
      )
    }

    this.api.on('didFinishLaunching', () => {
      this.log.debug('didFinishLaunching')
      if (config.refreshToken) {
        this.connectToApi().catch((e) => {
          this.log.error('Error connecting to API')
          this.log.error(e)
        })
      } else {
        this.log.warn(
          'Plugin is not configured. See the standalone README for homebridge-ring-hksv setup instructions.',
        )
      }
    })

    this.homebridgeAccessories = {}
  }

  configureAccessory(accessory: PlatformAccessory) {
    logInfo(
      `Configuring cached accessory ${accessory.UUID} ${accessory.displayName}`,
    )
    this.log.debug('%j', accessory)
    this.homebridgeAccessories[accessory.UUID] = accessory
  }

  async connectToApi() {
    const { api, config } = this,
      shouldRotateRingApiSession =
        config.forceRefreshRingApiSession && config.refreshToken,
      systemId = shouldRotateRingApiSession
        ? rotateSystemId(api.user.storagePath())
        : getSystemId(api.user.storagePath()),
      configuredHomeKitAccessoryTag = config.homeKitAccessoryTag?.trim(),
      accessoryIdSuffix = configuredHomeKitAccessoryTag
        ? `-${configuredHomeKitAccessoryTag}`
        : '',
      accessoryNameSuffix = configuredHomeKitAccessoryTag
        ? ` (${configuredHomeKitAccessoryTag})`
        : '',
      refreshTokenWithoutPushCredentials =
        (config.forceRefreshRingPushCredentials ||
          shouldRotateRingApiSession) &&
        config.refreshToken
          ? removePushCredentialsFromRefreshToken(
            config.refreshToken,
            Boolean(shouldRotateRingApiSession),
          )
          : undefined

    if (shouldRotateRingApiSession) {
      logInfo(
        'Forcing Ring API session refresh because forceRefreshRingApiSession is enabled',
      )
    }

    if (refreshTokenWithoutPushCredentials) {
      logInfo(
        'Forcing Ring push credential refresh because Ring push credentials were removed from the startup token',
      )
    }

    const ringApi = new RingApi({
        controlCenterDisplayName,
        ...config,
        ...(refreshTokenWithoutPushCredentials
          ? { refreshToken: refreshTokenWithoutPushCredentials }
          : {}),
        systemId,
      }),
      saveRefreshToken = createRefreshTokenSaver(
        this.api,
        config.refreshToken,
        Boolean(refreshTokenWithoutPushCredentials),
        this.pluginVersion,
      )

    ringApi.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) =>
      saveRefreshToken(newRefreshToken),
    )

    const locations = await ringApi.getLocations(),
      cachedAccessoryIds = Object.keys(this.homebridgeAccessories),
      platformAccessories: PlatformAccessory[] = [],
      externalAccessories: PlatformAccessory[] = [],
      activeAccessoryIds: string[] = []

    logInfo('Found the following locations:')

    locations.forEach((location) => {
      logInfo(`  locationId: ${location.id} - ${location.name}`)
    })

    await Promise.all(
      locations.map(async (location) => {
        const devices = await location.getDevices(),
          { cameras, chimes, intercoms } = location,
          allDevices = [...devices, ...cameras, ...chimes, ...intercoms],
          securityPanel = devices.find(
            (x) => x.deviceType === RingDeviceType.SecurityPanel,
          ),
          debugPrefix = debug ? 'TEST ' : '',
          hapDevices = allDevices.map((device) => {
            const isCamera = device instanceof RingCamera,
              isIntercomVideo =
                device instanceof RingIntercom &&
                device.deviceType === 'intercom_handset_video',
              cameraIdentitySalt =
                isCamera && config.externalCameraIdSalt
                  ? `-${config.externalCameraIdSalt}`
                  : '',
              // 'camera' forces bridged cameras from old plugin version to be seen as "stale"
              // 'intercam' gives Ring Intercom Video a distinct external-accessory UUID
              cameraIdDifferentiator = isCamera
                ? 'camera'
                : isIntercomVideo
                  ? 'intercam'
                  : '',
              AccessoryClass = (
                device instanceof RingCamera
                  ? Camera
                  : device instanceof RingChime
                  ? Chime
                  : device instanceof RingIntercom
                  ? Intercom
                  : getAccessoryClass(device)
              ) as (new (...args: any[]) => BaseAccessory<any>) | null

            return {
              deviceType: device.deviceType as string,
              device: device as any,
              isCamera,
              isIntercomVideo,
              id:
                device.id.toString() +
                cameraIdDifferentiator +
                cameraIdentitySalt +
                accessoryIdSuffix,
              name: device.name + accessoryNameSuffix,
              AccessoryClass,
            }
          }),
          hideDeviceIds = config.hideDeviceIds || [],
          onlyDeviceTypes = config.onlyDeviceTypes?.length
            ? config.onlyDeviceTypes
            : undefined

        if (config.showPanicButtons && securityPanel) {
          hapDevices.push({
            deviceType: securityPanel.deviceType,
            device: securityPanel,
            isCamera: false,
            isIntercomVideo: false,
            id: securityPanel.id.toString() + 'panic' + accessoryIdSuffix,
            name: 'Panic Buttons' + accessoryNameSuffix,
            AccessoryClass: PanicButtons,
          })
        }

        if (
          config.locationModePollingSeconds &&
          (await location.supportsLocationModeSwitching())
        ) {
          hapDevices.push({
            deviceType: 'location.mode',
            device: location,
            isCamera: false,
            isIntercomVideo: false,
            id: location.id + 'mode' + accessoryIdSuffix,
            name: location.name + ' Mode' + accessoryNameSuffix,
            AccessoryClass: LocationModeSwitch,
          })
        }

        logInfo(
          `Configuring ${cameras.length} cameras and ${hapDevices.length} devices for location "${location.name}" - locationId: ${location.id}`,
        )
        hapDevices.forEach(
          ({
            deviceType,
            device,
            isCamera,
            isIntercomVideo,
            id,
            name,
            AccessoryClass,
          }) => {
            const uuid = hap.uuid.generate(debugPrefix + id),
              displayName = debugPrefix + name

            if (
              !AccessoryClass ||
              (config.hideLightGroups &&
                deviceType === RingDeviceType.BeamsLightGroupSwitch) ||
              hideDeviceIds.includes(uuid) ||
              (onlyDeviceTypes && !onlyDeviceTypes.includes(deviceType))
            ) {
              if (!ignoreHiddenDeviceTypes.includes(deviceType)) {
                logInfo(`Hidden accessory ${uuid} ${deviceType} ${displayName}`)
              }
              return
            }

            if (isCamera && this.homebridgeAccessories[uuid]) {
              // Camera was previously bridged.  Remove it from the platform so that it can be added as an external accessory
              this.log.warn(
                `Camera ${displayName} was previously bridged. You will need to manually pair it as a new accessory.`,
              )
              this.api.unregisterPlatformAccessories(pluginName, platformName, [
                this.homebridgeAccessories[uuid],
              ])
              delete this.homebridgeAccessories[uuid]
            }

            const createHomebridgeAccessory = () => {
                const category = isCamera
                  ? hap.Categories.CAMERA
                  : isIntercomVideo
                    ? hap.Categories.VIDEO_DOORBELL
                    : hap.Categories.SECURITY_SYSTEM

                const accessory = new api.platformAccessory(
                  displayName,
                  uuid,
                  category,
                )

                if (isCamera) {
                  logInfo(
                    `Configured camera ${uuid} ${deviceType} ${displayName}`,
                  )
                  externalAccessories.push(accessory)
                } else if (isIntercomVideo) {
                  logInfo(
                    `Configured Ring Intercom Video ${uuid} ${deviceType} ${displayName}`,
                  )
                  externalAccessories.push(accessory)
                } else {
                  logInfo(
                    `Adding new accessory ${uuid} ${deviceType} ${displayName}`,
                  )
                  platformAccessories.push(accessory)
                }

                return accessory
              },
              homebridgeAccessory =
                this.homebridgeAccessories[uuid] || createHomebridgeAccessory(),
              accessory = new AccessoryClass(
                device as any,
                homebridgeAccessory,
                config,
              )
            accessory.initBase()

            this.homebridgeAccessories[uuid] = homebridgeAccessory
            activeAccessoryIds.push(uuid)
          },
        )
      }),
    )

    if (platformAccessories.length) {
      api.registerPlatformAccessories(
        pluginName,
        platformName,
        platformAccessories,
      )
    }

    if (externalAccessories.length) {
      api.publishExternalAccessories(pluginName, externalAccessories)
    }

    const staleAccessories = cachedAccessoryIds
      .filter((cachedId) => !activeAccessoryIds.includes(cachedId))
      .map((id) => this.homebridgeAccessories[id])

    staleAccessories.forEach((staleAccessory) => {
      logInfo(
        `Removing stale cached accessory ${staleAccessory.UUID} ${staleAccessory.displayName}`,
      )
    })

    if (staleAccessories.length) {
      this.api.unregisterPlatformAccessories(
        pluginName,
        platformName,
        staleAccessories,
      )
    }

  }
}

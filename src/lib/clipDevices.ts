import { detectionClipSource } from './recording';

/** What the clip decisions need to know of a device, free of the library's classes. */
export interface ClipDevice {
    serial: string;
    /** The device has the start livestream command. */
    hasLivestream: boolean;
    /** The station streams this device right now. */
    streaming: boolean;
}

/**
 * Another device of the station whose livestream a new livestream would end: a station carries
 * only one. Only devices with a livestream count; the station reports some without one (a sensor,
 * the station itself) as streaming.
 *
 * @param serial Serial of the device that wants to stream
 * @param devices Devices of its station
 * @returns The serial of that other device, undefined when the station is free
 */
export const livestreamBusyWith = (serial: string, devices: ClipDevice[]): string | undefined =>
    devices.find(other => other.serial !== serial && other.hasLivestream && other.streaming)?.serial;

/**
 * Whether a device can get clips: from its livestream, or as a camera on a HomeBase 3 the
 * HomeBase's recording, also without a livestream. A device type the library does not know counts
 * as a camera there, like the T8B00 of forum topic 85382 #109; pushes name recordings of cameras only.
 *
 * @param device The device
 * @param device.hasLivestream The device has the start livestream command
 * @param device.camera The device is a camera, or of a type the library does not know
 * @param stationType Device type of its station, -1 if unknown
 * @returns True when clip_path and the clip settings apply to it
 */
export const canGetClip = (device: { hasLivestream: boolean; camera: boolean }, stationType: number): boolean =>
    device.hasLivestream || (device.camera && detectionClipSource(stationType, false) === 'recording');

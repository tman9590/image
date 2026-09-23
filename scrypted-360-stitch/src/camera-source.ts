import sdk, { FFmpegInput, ScryptedDevice, ScryptedInterface, ScryptedMimeTypes, VideoCamera } from '@scrypted/sdk';
import fs from 'fs';
import os from 'os';
import path from 'path';
import jpeg from 'jpeg-js';
import { grabFrameJpeg } from './ffmpeg-utils';

const { systemManager, mediaManager } = sdk;

export function getCameraDevice(id: string): (ScryptedDevice & VideoCamera) {
    const device = systemManager.getDeviceById<VideoCamera>(id);
    if (!device)
        throw new Error(`source camera ${id} no longer exists`);
    if (!device.interfaces.includes(ScryptedInterface.VideoCamera))
        throw new Error(`source camera ${device.name} does not support VideoCamera`);
    return device as any;
}

// Resolves a source camera's live stream down to the raw ffmpeg "-i ..." input
// arguments Scrypted already knows how to build for it (rtsp url, credentials,
// rtsp_transport, etc), so the stitcher can fold it directly into its own
// single multi-input ffmpeg command instead of re-transcoding through an
// intermediate pipe per camera.
export async function getCameraFFmpegInput(id: string): Promise<FFmpegInput> {
    const device = getCameraDevice(id);
    const mo = await device.getVideoStream();
    const buffer = await mediaManager.convertMediaObjectToBuffer(mo, ScryptedMimeTypes.FFmpegInput);
    return JSON.parse(buffer.toString());
}

// Pulls a single decoded frame from a camera's actual video stream (not its
// separate snapshot interface) for the one-time calibration pass, so the
// pixel geometry matches exactly what the live stitcher will be warping.
export async function getCameraCalibrationFrame(id: string): Promise<{ width: number, height: number, data: Uint8Array }> {
    const ffmpegInput = await getCameraFFmpegInput(id);
    const outPath = path.join(os.tmpdir(), `scrypted-360-calib-${id.replace(/[^a-z0-9]/gi, '_')}-${Date.now()}.jpg`);
    try {
        await grabFrameJpeg(ffmpegInput, outPath);
        const buffer = fs.readFileSync(outPath);
        const decoded = jpeg.decode(buffer, { useTArray: true });
        return { width: decoded.width, height: decoded.height, data: decoded.data };
    }
    finally {
        fs.promises.unlink(outPath).catch(() => { });
    }
}

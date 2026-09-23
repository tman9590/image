import sdk, { Camera, FFmpegInput, MediaObject, MediaStreamOptions, PictureOptions, ResponseMediaStreamOptions, ScryptedDeviceBase, ScryptedInterface, ScryptedMimeTypes, Setting, SettingValue, Settings, VideoCamera } from '@scrypted/sdk';
import { StorageSettings } from '@scrypted/sdk/storage-settings';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { calibrate, CalibrationResult } from './calibration';
import { buildCameraMaps, writeGray16Pgm, writeGray8Pgm } from './panorama-maps';
import { cameraMapPaths, captureStitchedSnapshot, StitchConfig, StitchSession } from './stitch-session';

const { mediaManager } = sdk;

export class Stitched360Camera extends ScryptedDeviceBase implements Settings, VideoCamera, Camera {
    calibration: CalibrationResult | undefined;
    session: StitchSession | undefined;
    calibrating = false;

    storageSettings = new StorageSettings(this, {
        cameraIds: {
            title: 'Source Cameras',
            description: 'Pick the cameras to stitch, in left-to-right (or clockwise) physical order. ' +
                'Adjacent cameras should have roughly 20-40% overlapping field of view.',
            type: 'device',
            deviceFilter: `interfaces.includes("${ScryptedInterface.VideoCamera}")`,
            multiple: true,
            defaultValue: [],
            onPut: () => {
                this.storageSettings.values.calibrationStatus =
                    'Source camera selection changed. Click "Calibrate Now" to (re)build the panorama.';
            },
        },
        outputWidth: {
            title: 'Output Width (px)',
            description: 'Width of the stitched panorama. Height is derived automatically from the calibrated layout.',
            type: 'number',
            defaultValue: 3840,
        },
        overlapPercent: {
            title: 'Approximate Camera Overlap (%)',
            description: 'Used only as a fallback placement when a camera pair does not have enough shared, textured ' +
                'scenery for automatic feature-matching alignment.',
            type: 'number',
            defaultValue: 25,
        },
        featherPercent: {
            title: 'Blend Feather Width (% of output width)',
            description: 'How gradually overlapping cameras fade into each other. Higher values hide seams better but ' +
                'can soften moving subjects in the overlap zone.',
            type: 'number',
            defaultValue: 6,
        },
        fps: {
            title: 'Output Frame Rate',
            type: 'number',
            defaultValue: 15,
        },
        bitrateKbps: {
            title: 'Output Bitrate (kbps)',
            type: 'number',
            defaultValue: 4000,
        },
        idleStopSeconds: {
            title: 'Stop Stitching After Idle (seconds)',
            description: 'The stitch is CPU intensive and only runs while something is actually watching or recording ' +
                'it. 0 disables idle shutdown and keeps it running continuously.',
            type: 'number',
            defaultValue: 60,
        },
        calibrate: {
            title: 'Calibrate Now',
            description: 'Grabs one frame from each source camera, aligns them, and (re)builds the panorama. ' +
                'Run this after first setup, after changing the camera list, or if the cameras are physically moved.',
            type: 'button',
            onPut: async () => this.runCalibration(),
        },
        calibrationStatus: {
            title: 'Calibration Status',
            type: 'textarea',
            readonly: true,
            defaultValue: 'Not calibrated yet.',
        },
    });

    constructor(nativeId: string) {
        super(nativeId);
        const saved = this.storage.getItem('calibrationResult');
        if (saved) {
            try {
                this.calibration = JSON.parse(saved);
            }
            catch (e) {
                this.console.error('failed to load saved calibration', e);
            }
        }
    }

    async getSettings(): Promise<Setting[]> {
        return this.storageSettings.getSettings();
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        return this.storageSettings.putSetting(key, value);
    }

    private mapsDir(): string {
        const base = process.env.SCRYPTED_PLUGIN_VOLUME || os.tmpdir();
        const dir = path.join(base, 'files', this.nativeId!, 'maps');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    async runCalibration() {
        if (this.calibrating) {
            this.console.warn('calibration already in progress');
            return;
        }
        const cameraIds: string[] = this.storageSettings.values.cameraIds || [];
        if (cameraIds.length < 2) {
            this.storageSettings.values.calibrationStatus = 'Calibration failed: select at least 2 source cameras first.';
            return;
        }

        this.calibrating = true;
        this.storageSettings.values.calibrationStatus = `Calibrating ${cameraIds.length} cameras...`;
        try {
            this.session?.stop();

            const result = await calibrate(cameraIds, {
                outputWidth: Number(this.storageSettings.values.outputWidth) || 3840,
                overlapPercent: Number(this.storageSettings.values.overlapPercent) || 25,
            });

            const featherPx = Math.round(result.layout.outputWidth * (Number(this.storageSettings.values.featherPercent) || 6) / 100);
            const dir = this.mapsDir();
            for (let i = 0; i < cameraIds.length; i++) {
                const maps = buildCameraMaps(
                    result.layout.inverseHomographies[i],
                    result.sources[i].width, result.sources[i].height,
                    result.layout.outputWidth, result.layout.outputHeight,
                    featherPx);
                const paths = cameraMapPaths(dir, i);
                writeGray16Pgm(paths.xmapPath, result.layout.outputWidth, result.layout.outputHeight, maps.xmap);
                writeGray16Pgm(paths.ymapPath, result.layout.outputWidth, result.layout.outputHeight, maps.ymap);
                writeGray8Pgm(paths.alphaPath, result.layout.outputWidth, result.layout.outputHeight, maps.alpha);
            }

            this.calibration = result;
            this.storage.setItem('calibrationResult', JSON.stringify(result));

            let status = `Calibrated ${cameraIds.length} cameras at ${new Date().toLocaleString()} → ` +
                `${result.layout.outputWidth}x${result.layout.outputHeight}.`;
            if (result.warnings.length)
                status += `\n\nWarnings:\n` + result.warnings.map(w => `• ${w}`).join('\n');
            this.storageSettings.values.calibrationStatus = status;
        }
        catch (e) {
            this.console.error('calibration failed', e);
            this.storageSettings.values.calibrationStatus = `Calibration failed: ${e.message}`;
            throw e;
        }
        finally {
            this.calibrating = false;
        }
    }

    private buildStitchConfig(): StitchConfig {
        if (!this.calibration)
            throw new Error('this 360 camera has not been calibrated yet; open its settings and click "Calibrate Now"');
        return {
            cameraIds: this.calibration.sources.map(s => s.id),
            mapsDir: this.mapsDir(),
            outputWidth: this.calibration.layout.outputWidth,
            outputHeight: this.calibration.layout.outputHeight,
            fps: Number(this.storageSettings.values.fps) || 15,
            bitrateKbps: Number(this.storageSettings.values.bitrateKbps) || 4000,
            idleStopMs: (Number(this.storageSettings.values.idleStopSeconds) ?? 60) * 1000,
        };
    }

    private getSession(): StitchSession {
        if (!this.session)
            this.session = new StitchSession(this.console, () => this.buildStitchConfig());
        return this.session;
    }

    async getVideoStream(options?: MediaStreamOptions): Promise<MediaObject> {
        const config = this.buildStitchConfig();
        const session = this.getSession();
        const port = await session.ensureStarted();
        const url = `rtsp://127.0.0.1:${port}/stream`;
        const ffmpegInput: FFmpegInput = {
            url,
            inputArguments: ['-rtsp_transport', 'tcp', '-i', url],
            mediaStreamOptions: {
                id: 'stitched',
                video: {
                    width: config.outputWidth,
                    height: config.outputHeight,
                    codec: 'h264',
                },
                audio: null,
            },
        };
        return mediaManager.createMediaObject(Buffer.from(JSON.stringify(ffmpegInput)), ScryptedMimeTypes.FFmpegInput);
    }

    async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
        if (!this.calibration)
            return [];
        return [{
            id: 'stitched',
            name: '360 Stitched',
            video: {
                width: this.calibration.layout.outputWidth,
                height: this.calibration.layout.outputHeight,
                codec: 'h264',
            },
            audio: null,
        }];
    }

    async takePicture(options?: PictureOptions): Promise<MediaObject> {
        const config = this.buildStitchConfig();
        const buffer = await captureStitchedSnapshot(config);
        return mediaManager.createMediaObject(buffer, 'image/jpeg');
    }

    async getPictureOptions(): Promise<PictureOptions[]> {
        if (!this.calibration)
            return;
        return [{
            id: 'stitched',
            picture: {
                width: this.calibration.layout.outputWidth,
                height: this.calibration.layout.outputHeight,
            },
        }];
    }
}

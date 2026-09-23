import child_process from 'child_process';
import net from 'net';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { getCameraFFmpegInput } from './camera-source';
import { getFFmpegPath } from './ffmpeg-utils';
import { buildStitchFilterGraph } from './ffmpeg-filter-graph';
import { CameraMaps } from './panorama-maps';

export interface StitchConfig {
    cameraIds: string[];
    mapsDir: string; // directory containing cam{i}_x.pgm / _y.pgm / _a.pgm, already written by calibration
    outputWidth: number;
    outputHeight: number;
    fps: number;
    bitrateKbps: number;
    idleStopMs: number; // stop the ffmpeg process if no one has requested the stream for this long; 0 disables
}

export function cameraMapPaths(mapsDir: string, index: number): CameraMaps {
    return {
        xmapPath: path.join(mapsDir, `cam${index}_x.pgm`),
        ymapPath: path.join(mapsDir, `cam${index}_y.pgm`),
        alphaPath: path.join(mapsDir, `cam${index}_a.pgm`),
    };
}

async function findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const address = srv.address();
            const port = typeof address === 'object' && address ? address.port : undefined;
            srv.close(() => port ? resolve(port) : reject(new Error('could not allocate a local port')));
        });
        srv.on('error', reject);
    });
}

async function resolveInputArgs(cameraIds: string[]): Promise<string[]> {
    const inputArgs: string[] = [];
    for (const id of cameraIds) {
        const ffmpegInput = await getCameraFFmpegInput(id);
        inputArgs.push(...(ffmpegInput.inputArguments || []));
    }
    return inputArgs;
}

// Long-lived ffmpeg process that continuously stitches every configured
// source camera into one panorama and republishes it as a local RTSP stream
// (ffmpeg acts as its own RTSP server via -rtsp_flags listen). Scrypted's
// VideoCamera.getVideoStream() just hands consumers that local rtsp:// url;
// the actual per-frame remap/blend work all happens inside this one process.
export class StitchSession {
    process: child_process.ChildProcess | undefined;
    port: number | undefined;
    starting: Promise<void> | undefined;
    lastError: string | undefined;
    private stopTimer: NodeJS.Timeout | undefined;

    constructor(public console: Console, public getConfig: () => StitchConfig) {
    }

    async ensureStarted(): Promise<number> {
        this.touch();
        if (this.process && this.port)
            return this.port;
        if (!this.starting) {
            this.starting = this.start().finally(() => this.starting = undefined);
        }
        await this.starting;
        if (!this.port)
            throw new Error(this.lastError || 'stitch ffmpeg failed to start');
        return this.port;
    }

    // Resets the idle-stop timer; called every time a consumer asks for the
    // stream so the ffmpeg process stays alive while something is actively
    // watching/recording it, and shuts down after a period with no requests.
    private touch() {
        const idleStopMs = this.getConfig().idleStopMs;
        if (this.stopTimer) {
            clearTimeout(this.stopTimer);
            this.stopTimer = undefined;
        }
        if (idleStopMs > 0) {
            this.stopTimer = setTimeout(() => this.stop(), idleStopMs);
        }
    }

    private async start() {
        const config = this.getConfig();
        if (config.cameraIds.length < 2)
            throw new Error('need at least 2 calibrated source cameras; run Calibrate first');

        const port = await findFreePort();
        const ffmpegPath = await getFFmpegPath();
        const inputArgs = await resolveInputArgs(config.cameraIds);
        const camMaps = config.cameraIds.map((_, i) => cameraMapPaths(config.mapsDir, i));
        const { filterComplex, finalLabel } = buildStitchFilterGraph(camMaps, config.outputWidth, config.outputHeight, config.fps);

        const args = [
            '-hide_banner', '-loglevel', 'warning',
            ...inputArgs,
            '-filter_complex', filterComplex,
            '-map', `[${finalLabel}]`,
            '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
            '-b:v', `${config.bitrateKbps}k`, '-maxrate', `${config.bitrateKbps}k`, '-bufsize', `${config.bitrateKbps * 2}k`,
            '-g', `${config.fps * 2}`,
            '-pix_fmt', 'yuv420p',
            '-f', 'rtsp', '-rtsp_transport', 'tcp', '-rtsp_flags', 'listen',
            `rtsp://127.0.0.1:${port}/stream`,
        ];

        this.console.log('starting 360 stitch ffmpeg:', ffmpegPath, args.join(' '));
        const proc = child_process.spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        this.process = proc;
        this.port = port;
        this.lastError = undefined;

        let stderrTail = '';
        proc.stderr?.on('data', (d) => {
            stderrTail = (stderrTail + d.toString()).slice(-4000);
        });
        proc.on('exit', (code) => {
            this.console.log(`360 stitch ffmpeg exited (code ${code})`);
            if (code !== 0)
                this.lastError = stderrTail;
            if (this.process === proc) {
                this.process = undefined;
                this.port = undefined;
            }
        });
        proc.on('error', (err) => {
            this.lastError = err.message;
        });

        // give the rtsp listener a moment to bind before handing the url back to a consumer
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (!this.process)
            throw new Error(`ffmpeg exited immediately: ${this.lastError || 'unknown error'}`);
    }

    stop() {
        if (this.stopTimer) {
            clearTimeout(this.stopTimer);
            this.stopTimer = undefined;
        }
        if (this.process) {
            this.process.kill();
            this.process = undefined;
            this.port = undefined;
        }
    }

}

// One-shot capture used for Camera.takePicture(): runs the same filter graph
// against a single frame from each source camera, independent of whether the
// live StitchSession is currently running.
export async function captureStitchedSnapshot(config: StitchConfig): Promise<Buffer> {
    const ffmpegPath = await getFFmpegPath();
    const inputArgs = await resolveInputArgs(config.cameraIds);
    const camMaps = config.cameraIds.map((_, i) => cameraMapPaths(config.mapsDir, i));
    const { filterComplex, finalLabel } = buildStitchFilterGraph(camMaps, config.outputWidth, config.outputHeight, 1);

    const outPath = path.join(os.tmpdir(), `scrypted-360-snapshot-${Date.now()}.jpg`);
    const args = [
        '-y', '-hide_banner', '-loglevel', 'warning',
        ...inputArgs,
        '-filter_complex', filterComplex,
        '-map', `[${finalLabel}]`,
        '-frames:v', '1', '-q:v', '2',
        outPath,
    ];

    await new Promise<void>((resolve, reject) => {
        const proc = child_process.spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        proc.stderr?.on('data', d => stderr += d.toString());
        proc.on('exit', code => code === 0 ? resolve() : reject(new Error(`stitched snapshot capture failed (exit ${code}): ${stderr.slice(-2000)}`)));
        proc.on('error', reject);
    });

    try {
        return fs.readFileSync(outPath);
    }
    finally {
        fs.promises.unlink(outPath).catch(() => { });
    }
}

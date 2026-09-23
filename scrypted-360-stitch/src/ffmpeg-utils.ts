import sdk, { FFmpegInput } from '@scrypted/sdk';
import child_process from 'child_process';

const { mediaManager } = sdk;

export async function getFFmpegPath(): Promise<string> {
    return mediaManager.getFFmpegPath();
}

// Grabs a single frame from a camera's real video stream (rather than its
// separate snapshot/Camera interface, which is frequently a different
// resolution or aspect ratio than the actual video feed) so the geometry
// computed at calibration time matches what the live stitcher will see.
export async function grabFrameJpeg(ffmpegInput: FFmpegInput, outPath: string) {
    const ffmpegPath = await getFFmpegPath();
    const args = [
        '-y',
        ...(ffmpegInput.inputArguments || []),
        '-frames:v', '1',
        '-q:v', '2',
        outPath,
    ];
    await new Promise<void>((resolve, reject) => {
        const proc = child_process.spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', d => stderr += d.toString());
        proc.on('exit', code => code === 0 ? resolve() : reject(new Error(`ffmpeg frame grab failed (exit ${code}): ${stderr.slice(-2000)}`)));
        proc.on('error', reject);
    });
}

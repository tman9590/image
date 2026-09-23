import fs from 'fs';

// 3x3 row-major homogeneous matrix: [x' y' w']^T = H * [x y 1]^T
export type Mat3 = [number, number, number, number, number, number, number, number, number];

export const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function multiply3x3(a: Mat3, b: Mat3): Mat3 {
    const r: number[] = new Array(9).fill(0);
    for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) {
            let sum = 0;
            for (let k = 0; k < 3; k++)
                sum += a[row * 3 + k] * b[k * 3 + col];
            r[row * 3 + col] = sum;
        }
    }
    return r as Mat3;
}

export function invert3x3(m: Mat3): Mat3 {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const D = -(b * i - c * h);
    const E = a * i - c * g;
    const F = -(a * h - b * g);
    const G = b * f - c * e;
    const H = -(a * f - c * d);
    const I = a * e - b * d;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-12)
        throw new Error('homography is not invertible');
    const invDet = 1 / det;
    return [A * invDet, D * invDet, G * invDet, B * invDet, E * invDet, H * invDet, C * invDet, F * invDet, I * invDet];
}

export function applyHomography(m: Mat3, x: number, y: number): [number, number] {
    const w = m[6] * x + m[7] * y + m[8];
    const px = (m[0] * x + m[1] * y + m[2]) / w;
    const py = (m[3] * x + m[4] * y + m[5]) / w;
    return [px, py];
}

export function translationMat3(tx: number, ty: number): Mat3 {
    return [1, 0, tx, 0, 1, ty, 0, 0, 1];
}

export function scaleMat3(s: number): Mat3 {
    return [s, 0, 0, 0, s, 0, 0, 0, 1];
}

export interface SourceCamera {
    id: string;
    width: number;
    height: number;
    // maps this camera's raw pixel coordinates into the *unscaled* common panorama frame
    homography: Mat3;
}

export interface PanoramaLayout {
    outputWidth: number;
    outputHeight: number;
    // per camera, maps *panorama output pixel* coordinates back to this camera's raw source pixels
    inverseHomographies: Mat3[];
}

// Projects every camera's 4 corners through its homography, finds the union
// bounding box, then rescales+translates every homography so the union maps
// onto a canvas exactly targetWidth wide (height follows the aspect ratio of
// the union box).
export function computePanoramaLayout(cameras: SourceCamera[], targetWidth: number): PanoramaLayout {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const cam of cameras) {
        const corners: [number, number][] = [[0, 0], [cam.width, 0], [0, cam.height], [cam.width, cam.height]];
        for (const [x, y] of corners) {
            const [px, py] = applyHomography(cam.homography, x, y);
            minX = Math.min(minX, px);
            minY = Math.min(minY, py);
            maxX = Math.max(maxX, px);
            maxY = Math.max(maxY, py);
        }
    }
    const rawWidth = maxX - minX;
    const rawHeight = maxY - minY;
    const scale = targetWidth / rawWidth;
    // even output dimensions, required by most video encoders (yuv420 chroma subsampling)
    const outputWidth = Math.round(targetWidth / 2) * 2;
    const outputHeight = Math.round((rawHeight * scale) / 2) * 2;

    const normalize = multiply3x3(scaleMat3(scale), translationMat3(-minX, -minY));
    const inverseHomographies = cameras.map(cam => {
        // panorama(unscaled) = cam.homography * source
        // panorama(scaled)   = normalize * cam.homography * source
        const full = multiply3x3(normalize, cam.homography);
        return invert3x3(full);
    });

    return { outputWidth, outputHeight, inverseHomographies };
}

export interface CameraMaps {
    xmapPath: string;
    ymapPath: string;
    alphaPath: string;
}

// For every output pixel, looks up where it falls in this camera's raw frame
// (via the inverse homography), and builds:
//  - xmap/ymap: 16-bit source pixel coordinates consumed by ffmpeg's `remap` filter
//  - alpha: an 8-bit mask that linearly feathers to 0 near the edges of this
//    camera's coverage, so overlapping neighbors blend smoothly via `overlay`
//    instead of showing a hard seam.
export function buildCameraMaps(inverseHomography: Mat3, srcWidth: number, srcHeight: number,
    outputWidth: number, outputHeight: number, featherPx: number): { xmap: Uint16Array, ymap: Uint16Array, alpha: Uint8Array } {

    const xmap = new Uint16Array(outputWidth * outputHeight);
    const ymap = new Uint16Array(outputWidth * outputHeight);
    const valid = new Uint8Array(outputWidth * outputHeight);

    for (let y = 0; y < outputHeight; y++) {
        for (let x = 0; x < outputWidth; x++) {
            const [sx, sy] = applyHomography(inverseHomography, x, y);
            const idx = y * outputWidth + x;
            const isValid = sx >= 0 && sx < srcWidth - 1 && sy >= 0 && sy < srcHeight - 1;
            valid[idx] = isValid ? 1 : 0;
            xmap[idx] = Math.min(65535, Math.max(0, Math.round(sx)));
            ymap[idx] = Math.min(65535, Math.max(0, Math.round(sy)));
        }
    }

    const alpha = new Uint8Array(outputWidth * outputHeight);
    const leftDist = new Int32Array(outputWidth);
    const rightDist = new Int32Array(outputWidth);
    for (let y = 0; y < outputHeight; y++) {
        const rowOff = y * outputWidth;
        let run = 0;
        for (let x = 0; x < outputWidth; x++) {
            run = valid[rowOff + x] ? run + 1 : 0;
            leftDist[x] = run;
        }
        run = 0;
        for (let x = outputWidth - 1; x >= 0; x--) {
            run = valid[rowOff + x] ? run + 1 : 0;
            rightDist[x] = run;
        }
        for (let x = 0; x < outputWidth; x++) {
            if (!valid[rowOff + x]) {
                alpha[rowOff + x] = 0;
                continue;
            }
            const dist = Math.min(leftDist[x], rightDist[x]);
            const weight = featherPx > 0 ? Math.min(1, dist / featherPx) : 1;
            alpha[rowOff + x] = Math.round(255 * weight);
        }
    }

    return { xmap, ymap, alpha };
}

// Binary PGM (P5). 16-bit samples are big-endian per the PNM spec, which is
// what ffmpeg's pgm decoder expects for maxval > 255.
export function writeGray16Pgm(filePath: string, width: number, height: number, data: Uint16Array) {
    const header = Buffer.from(`P5\n${width} ${height}\n65535\n`, 'ascii');
    const body = Buffer.alloc(width * height * 2);
    for (let i = 0; i < data.length; i++)
        body.writeUInt16BE(data[i], i * 2);
    fs.writeFileSync(filePath, Buffer.concat([header, body]));
}

export function writeGray8Pgm(filePath: string, width: number, height: number, data: Uint8Array) {
    const header = Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii');
    fs.writeFileSync(filePath, Buffer.concat([header, Buffer.from(data)]));
}

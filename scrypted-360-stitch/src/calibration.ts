import { loadOpenCv } from './opencv-loader';
import { getCameraCalibrationFrame } from './camera-source';
import { computePanoramaLayout, IDENTITY_MAT3, Mat3, multiply3x3, PanoramaLayout, SourceCamera, translationMat3 } from './panorama-maps';

export interface CalibrationOptions {
    outputWidth: number;
    overlapPercent: number;
    numFeatures?: number;
}

export interface CalibrationResult {
    layout: PanoramaLayout;
    sources: { id: string, width: number, height: number }[];
    warnings: string[];
}

// Estimates the homography that maps camera `curr`'s pixels into camera
// `prev`'s pixel frame by detecting ORB features in both grayscale frames
// and fitting a RANSAC homography over the matched keypoints. Returns
// undefined (with a reason) if the scene doesn't have enough texture/matches
// for a reliable fit, so the caller can fall back to a fixed placement
// instead of hard-failing calibration.
function estimatePairHomography(cv: any, prevGray: any, currGray: any, numFeatures: number):
    { homography: Mat3 } | { failReason: string } {

    const orb = new cv.ORB(numFeatures);
    const kpPrev = new cv.KeyPointVector();
    const descPrev = new cv.Mat();
    const kpCurr = new cv.KeyPointVector();
    const descCurr = new cv.Mat();
    const emptyMask = new cv.Mat();

    try {
        orb.detectAndCompute(prevGray, emptyMask, kpPrev, descPrev);
        orb.detectAndCompute(currGray, emptyMask, kpCurr, descCurr);

        if (descPrev.rows < 8 || descCurr.rows < 8)
            return { failReason: `not enough features detected (${descPrev.rows}/${descCurr.rows})` };

        const bf = new cv.BFMatcher(cv.NORM_HAMMING, true);
        const matches = new cv.DMatchVector();
        bf.match(descCurr, descPrev, matches);

        try {
            const scored: { queryIdx: number, trainIdx: number, distance: number }[] = [];
            for (let i = 0; i < matches.size(); i++) {
                const m = matches.get(i);
                scored.push({ queryIdx: m.queryIdx, trainIdx: m.trainIdx, distance: m.distance });
            }
            scored.sort((a, b) => a.distance - b.distance);
            const best = scored.slice(0, Math.min(200, scored.length));

            if (best.length < 8)
                return { failReason: `not enough good matches (${best.length})` };

            const srcArr: number[] = [];
            const dstArr: number[] = [];
            for (const m of best) {
                const p = kpCurr.get(m.queryIdx).pt;
                const q = kpPrev.get(m.trainIdx).pt;
                srcArr.push(p.x, p.y);
                dstArr.push(q.x, q.y);
            }
            const srcMat = cv.matFromArray(best.length, 1, cv.CV_32FC2, srcArr);
            const dstMat = cv.matFromArray(best.length, 1, cv.CV_32FC2, dstArr);
            const mask = new cv.Mat();
            try {
                const H = cv.findHomography(srcMat, dstMat, cv.RANSAC, 3, mask);
                try {
                    if (H.empty() || H.rows !== 3 || H.cols !== 3)
                        return { failReason: 'homography fit failed' };

                    let inliers = 0;
                    for (let i = 0; i < mask.rows; i++)
                        if (mask.data[i])
                            inliers++;
                    if (inliers < 8)
                        return { failReason: `too few RANSAC inliers (${inliers}/${best.length})` };

                    const d = H.data64F as Float64Array;
                    const homography: Mat3 = [d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8]];
                    return { homography };
                }
                finally {
                    H.delete();
                }
            }
            finally {
                mask.delete();
                srcMat.delete();
                dstMat.delete();
            }
        }
        finally {
            matches.delete();
        }
    }
    finally {
        orb.delete();
        kpPrev.delete();
        descPrev.delete();
        kpCurr.delete();
        descCurr.delete();
        emptyMask.delete();
    }
}

export async function calibrate(cameraIds: string[], options: CalibrationOptions): Promise<CalibrationResult> {
    if (cameraIds.length < 2)
        throw new Error('at least 2 source cameras are required to stitch a panorama');

    const cv = await loadOpenCv();
    const warnings: string[] = [];
    const numFeatures = options.numFeatures ?? 1500;

    const frames = await Promise.all(cameraIds.map(id => getCameraCalibrationFrame(id)));

    const grays = frames.map(f => {
        const rgba = cv.matFromArray(f.height, f.width, cv.CV_8UC4, f.data);
        const gray = new cv.Mat();
        cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
        rgba.delete();
        return gray;
    });

    try {
        const homographies: Mat3[] = [IDENTITY_MAT3];
        for (let i = 1; i < cameraIds.length; i++) {
            const pairLabel = `camera ${i - 1} → ${i}`;
            const fallbackDx = frames[i].width * (1 - options.overlapPercent / 100);
            let hCurrToPrev: Mat3;

            try {
                const outcome = estimatePairHomography(cv, grays[i - 1], grays[i], numFeatures);
                if ('homography' in outcome) {
                    hCurrToPrev = outcome.homography;
                }
                else {
                    warnings.push(`${pairLabel}: falling back to a fixed side-by-side placement (${outcome.failReason}). ` +
                        `Alignment will be approximate — make sure adjacent cameras share overlapping, textured scenery and re-run Calibrate.`);
                    hCurrToPrev = translationMat3(fallbackDx, 0);
                }
            }
            catch (e) {
                warnings.push(`${pairLabel}: calibration error (${e.message}), using fixed side-by-side placement`);
                hCurrToPrev = translationMat3(fallbackDx, 0);
            }

            // chain: this camera's frame -> previous camera's frame -> ... -> reference (camera 0) frame
            homographies.push(multiply3x3(homographies[i - 1], hCurrToPrev));
        }

        const sourceCameras: SourceCamera[] = cameraIds.map((id, i) => ({
            id,
            width: frames[i].width,
            height: frames[i].height,
            homography: homographies[i],
        }));

        const layout = computePanoramaLayout(sourceCameras, options.outputWidth);

        return {
            layout,
            sources: sourceCameras.map(c => ({ id: c.id, width: c.width, height: c.height })),
            warnings,
        };
    }
    finally {
        for (const g of grays)
            g.delete();
    }
}

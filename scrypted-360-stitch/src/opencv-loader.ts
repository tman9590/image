// @techstark/opencv-js is a WebAssembly build of OpenCV. It has no native
// build step, so it works on every platform Scrypted runs on (Docker, NAS,
// macOS, Windows) unlike native bindings such as opencv4nodejs. It is only
// needed during the one-time calibration pass, never on the live frame path.
let cvPromise: Promise<any> | undefined;

export function loadOpenCv(): Promise<any> {
    if (!cvPromise) {
        cvPromise = (async () => {
            const cv: any = require('@techstark/opencv-js');
            if (cv.calledRun)
                return cv;
            await new Promise<void>((resolve) => {
                cv.onRuntimeInitialized = () => resolve();
            });
            return cv;
        })();
    }
    return cvPromise;
}

# 360 Camera Stitcher

A [Scrypted](https://www.scrypted.app/) NVR plugin that stitches two or more
fixed-mount cameras with overlapping fields of view into a single live,
continuously-updating panorama ("360 shot"), exposed to the rest of Scrypted
(NVR recording, HomeKit, Google Home, live dashboard, etc.) as an ordinary
virtual camera device.

## How it works

1. **Add a 360 Camera.** From the plugin's page in Scrypted, create a new
   "360 Camera" device. You can create more than one if you have multiple
   camera rigs.
2. **Pick source cameras.** In the new device's settings, choose the existing
   Scrypted cameras to stitch, in left-to-right (or clockwise) physical
   order. Each pair of neighboring cameras should share roughly 20-40% of
   their field of view.
3. **Calibrate.** Click **Calibrate Now**. The plugin grabs one frame from
   each camera's real video stream, detects matching features (ORB) in the
   overlap between each neighboring pair, and fits a homography that aligns
   them into one continuous panorama coordinate space. This alignment is
   baked once into a pair of per-pixel remap images plus a blend/feather
   mask per camera, saved to disk under the plugin's data volume — nothing
   about calibration runs on the live per-frame path.
4. **Watch it live.** The device now behaves like any other Scrypted camera.
   Every time something requests its video stream (NVR recording, the live
   dashboard, a HomeKit/Google Home view, ...), the plugin spawns a single
   `ffmpeg` process that:
   - pulls each source camera's stream using the exact same input Scrypted
     itself would use for that camera,
   - warps each one into panorama space with `ffmpeg`'s native `remap`
     filter using the maps calibration produced,
   - blends overlapping regions together with `alphamerge` + `overlay` using
     the feathered blend mask, and
   - republishes the composited panorama as a local RTSP stream that the
     virtual camera device serves onward.

   The stitch process shuts itself down after a configurable idle period
   with no viewers (default 60s) so idle 360 cameras don't burn CPU
   continuously, and respawns on the next request.

Because calibration is a one-time, fixed-mount alignment rather than
per-frame feature matching, the live path is comparatively cheap: it's a
constant number of `remap`/`overlay` filter passes per camera, entirely
inside `ffmpeg`, with no WASM/OpenCV work at stream time.

## Requirements

- Cameras must be in a **fixed physical arrangement** — if a camera is moved,
  re-run Calibrate.
- Your Scrypted server's `ffmpeg` build needs the `remap` filter (standard
  in modern ffmpeg builds; verify with `ffmpeg -filters | grep remap` on the
  server if you're unsure).
- Adjacent cameras need enough **overlap and visual texture** for automatic
  alignment. If a pair can't be matched automatically, calibration falls
  back to a fixed side-by-side placement based on the "Approximate Camera
  Overlap %" setting and reports a warning in the Calibration Status field —
  the panorama will still stitch, just with less precise seams for that
  pair.

## Known limitations (v1)

- **Sequential chaining, not full loop closure.** Alignment is computed
  camera-by-camera relative to its left neighbor (camera 0 is the
  reference frame). This works well for an arc of a few cameras (a typical
  3-6 camera rig covering most or all of a scene), but a fully closed 360°
  loop will accumulate some drift at the seam where the last camera meets
  the first, since there's no global bundle adjustment. For a true seamless
  closed loop this would need multi-camera pose optimization, not just
  pairwise homographies.
- **Linear feather blending, not multi-band blending.** Overlaps fade
  linearly over the configured feather width rather than using
  frequency-aware (Laplacian pyramid) blending, so exposure/color
  differences between cameras can still be visible as a soft band in
  the overlap. Matching exposure/white-balance across cameras up front
  gives the best results.
- **No lens dewarping.** Calibration assumes each source camera's stream is
  already a rectilinear (non-fisheye) view. A fisheye source should be
  dewarped by its own camera/plugin before being selected here.
- Perspective-correct stitching, by nature, only stays perfectly aligned for
  subjects at roughly the distance the cameras were calibrated against;
  very close objects crossing a seam can show minor doubling/warping, same
  as any homography-based panorama.

## Settings reference (per 360 Camera device)

| Setting | Description |
|---|---|
| Source Cameras | Ordered list of existing Scrypted cameras to stitch |
| Output Width | Panorama output width in pixels (height is derived) |
| Approximate Camera Overlap % | Fallback placement estimate if auto-alignment fails for a pair |
| Blend Feather Width % | How wide the cross-fade is between overlapping cameras |
| Output Frame Rate | FPS of the stitched stream |
| Output Bitrate | Encoder target bitrate |
| Stop Stitching After Idle | Seconds of no viewers before the ffmpeg process is torn down (0 = never) |
| Calibrate Now | (Re)runs alignment and rebuilds the panorama maps |
| Calibration Status | Read-only summary/warnings from the last calibration |

## Development

This follows the standard Scrypted plugin project layout (see the
[Scrypted plugin developer docs](https://developer.scrypted.app/plugins.html)).

```sh
npm install
npx scrypted-setup-project
npm run scrypted-deploy-debug   # deploy + debug against your Scrypted server
```

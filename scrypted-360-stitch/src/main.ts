import sdk, { DeviceCreator, DeviceCreatorSettings, DeviceProvider, ScryptedDeviceBase, ScryptedDeviceType, ScryptedInterface, Setting } from '@scrypted/sdk';
import { Stitched360Camera } from './stitched-camera';

const { deviceManager } = sdk;

class Stitch360Plugin extends ScryptedDeviceBase implements DeviceProvider, DeviceCreator {
    devices = new Map<string, Stitched360Camera>();

    constructor() {
        super();
        // recreate previously configured 360 cameras on plugin restart
        for (const nativeId of deviceManager.getNativeIds()) {
            if (nativeId)
                this.getDevice(nativeId);
        }
    }

    async getCreateDeviceSettings(): Promise<Setting[]> {
        return [
            {
                key: 'name',
                title: 'Name',
                description: 'e.g. "Backyard 360" or "Driveway Panorama"',
                placeholder: '360 Camera',
            },
        ];
    }

    async createDevice(settings: DeviceCreatorSettings): Promise<string> {
        const nativeId = `stitch360-${Math.random().toString(36).slice(2)}`;
        const name = settings.name?.toString() || '360 Camera';
        await deviceManager.onDeviceDiscovered({
            nativeId,
            name,
            type: ScryptedDeviceType.Camera,
            interfaces: [
                ScryptedInterface.VideoCamera,
                ScryptedInterface.Camera,
                ScryptedInterface.Settings,
            ],
        });
        return nativeId;
    }

    async getDevice(nativeId: string): Promise<Stitched360Camera> {
        if (!this.devices.has(nativeId))
            this.devices.set(nativeId, new Stitched360Camera(nativeId));
        return this.devices.get(nativeId)!;
    }

    async releaseDevice(id: string, nativeId: string): Promise<void> {
        const device = this.devices.get(nativeId);
        device?.session?.stop();
        this.devices.delete(nativeId);
    }
}

export default Stitch360Plugin;

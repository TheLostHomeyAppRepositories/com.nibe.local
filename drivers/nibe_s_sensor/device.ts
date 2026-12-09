import {NibeSensorDevice} from '../../lib/sensor-device';
import {sProfile} from '../nibe_s/profile';

// Thin S-series Room sensor device: the implementation is lib/sensor-device.ts.
class NibeSSensorDevice extends NibeSensorDevice {
    profile = sProfile;
}

module.exports = NibeSSensorDevice;

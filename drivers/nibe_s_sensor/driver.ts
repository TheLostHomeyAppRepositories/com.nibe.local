import {NibeSensorDriver} from '../../lib/sensor-driver';
import {sProfile} from '../nibe_s/profile';

// Thin S-series Room sensor driver: the implementation is lib/sensor-driver.ts. Reads through the
// connections of the Nibe S-series driver's devices, so it shares that driver's profile object.
class NibeSSensorDriver extends NibeSensorDriver {
    profile = sProfile;
    pumpDriverId = 'nibe_s';
}

module.exports = NibeSSensorDriver;

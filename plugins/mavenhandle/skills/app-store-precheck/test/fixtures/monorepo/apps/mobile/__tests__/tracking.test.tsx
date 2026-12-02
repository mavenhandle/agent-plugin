// A test that mentions tracking and the camera must never count as app code.
import { requestTrackingPermissionsAsync } from 'expo-tracking-transparency';
it('asks', async () => { await requestTrackingPermissionsAsync(); });

import { GoogleSignin } from '@react-native-google-signin/google-signin';
import * as Keychain from 'react-native-keychain';

export async function signIn() {
  const user = await GoogleSignin.signIn();
  await Keychain.setGenericPassword('session', String(user), {
    accessControl: Keychain.ACCESS_CONTROL.BIOMETRY_ANY,
  });
}

import { CameraView, useCameraPermissions } from 'expo-camera';
import AsyncStorage from '@react-native-async-storage/async-storage';

export function Capture() {
  const [permission, requestPermission] = useCameraPermissions();
  if (!permission?.granted) requestPermission();
  return <CameraView style={{ flex: 1 }} />;
}

export const saveNote = (note) => AsyncStorage.setItem('note', JSON.stringify(note));

package io.wallport.display;

import android.app.admin.DeviceAdminReceiver;

/**
 * Present so the app can be made device owner
 * (adb shell dpm set-device-owner io.wallport.display/.AdminReceiver),
 * which is what allows a full kiosk lock. It does nothing by itself.
 */
public class AdminReceiver extends DeviceAdminReceiver {
}

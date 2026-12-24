package io.wallport.display;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Opens the display when the device starts. Recent Android versions only allow
 * this for the home app or a device owner; elsewhere it is quietly ignored, and
 * choosing Wallport as the home app does the same job.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            Intent start = new Intent(context, MainActivity.class);
            start.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(start);
        } catch (RuntimeException ignored) {
            // Not allowed to start from the background on this device.
        }
    }
}

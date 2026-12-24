package io.wallport.display;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * The whole app: one full-screen view of a Wallport server's display page.
 *
 * It never shows a browser error or a blank page. Until Wallport's page has
 * loaded once it shows its own "connecting" text and keeps retrying; after
 * that the page itself keeps the last picture and reconnects by itself, so
 * this activity never reloads it.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "wallport";
    private static final String KEY_SERVER = "server";
    private static final int SETTINGS_TAPS = 7;
    private static final long SETTINGS_TAP_WINDOW_MS = 5000;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable retry = new Runnable() {
        @Override
        public void run() {
            load();
        }
    };

    private SharedPreferences prefs;
    private FrameLayout root;
    private WebView web;
    private TextView status;
    private View setup;
    private EditText address;
    private TextView setupError;
    private Button cancel;

    private String server = "";
    /** True once Wallport's page has loaded and taken over. */
    private boolean live;
    private boolean failed;
    private long retryMs = 2000;
    private int cornerTaps;
    private long firstCornerTap;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        server = prefs.getString(KEY_SERVER, "");

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(0x0b, 0x0d, 0x10));
        setContentView(root);

        status = new TextView(this);
        status.setTextColor(Color.rgb(0x8b, 0x92, 0x9c));
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        status.setGravity(Gravity.CENTER);
        status.setPadding(dp(32), dp(32), dp(32), dp(32));
        root.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        buildSetup();
        applyKioskPolicies();

        if (server.isEmpty()) {
            showSetup(false);
        } else {
            load();
        }
    }

    // ---- the page -----------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createWebView() {
        WebView view = new WebView(this);
        view.setBackgroundColor(Color.rgb(0x0b, 0x0d, 0x10));
        view.setOverScrollMode(View.OVER_SCROLL_NEVER);
        view.setVerticalScrollBarEnabled(false);
        view.setHorizontalScrollBarEnabled(false);
        view.setHapticFeedbackEnabled(false);
        view.setLongClickable(false);
        view.setOnLongClickListener(new View.OnLongClickListener() {
            @Override
            public boolean onLongClick(View v) {
                return true; // no text selection or context menus on a wall
            }
        });

        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        // The display's identity lives in the page's local storage.
        settings.setDomStorageEnabled(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setUserAgentString(settings.getUserAgentString() + " WallportDisplay/" + BuildConfig.VERSION_NAME);

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView v, String url, String message, JsResult result) {
                result.cancel(); // nobody is there to dismiss a dialog
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView v, String url, String message, JsResult result) {
                result.cancel();
                return true;
            }
        });

        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                failed = false;
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                if (failed || live) return;
                live = true;
                retryMs = 2000;
                web.setVisibility(View.VISIBLE);
                status.setVisibility(View.GONE);
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView v, int errorCode, String description, String failingUrl) {
                if (failingUrl != null && failingUrl.equals(v.getUrl())) pageFailed();
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) pageFailed();
            }

            @Override
            public void onReceivedHttpError(WebView v, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame()) pageFailed();
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url) {
                return !sameServer(Uri.parse(url));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                return !sameServer(request.getUrl());
            }

            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                // The page's process died (often low memory). Start it again rather than crash.
                handler.post(new Runnable() {
                    @Override
                    public void run() {
                        load();
                    }
                });
                return true;
            }
        });
        return view;
    }

    /** Only Wallport's own pages may be shown; nothing may navigate the display elsewhere. */
    private boolean sameServer(Uri target) {
        Uri home = Uri.parse(server);
        return target != null
                && equal(home.getScheme(), target.getScheme())
                && equal(home.getHost(), target.getHost())
                && home.getPort() == target.getPort();
    }

    private static boolean equal(String a, String b) {
        return a != null && a.equalsIgnoreCase(b);
    }

    /** Loads the server's display page from scratch, hidden until it has arrived. */
    private void load() {
        handler.removeCallbacks(retry);
        if (server.isEmpty()) return;
        if (web != null) {
            root.removeView(web);
            web.destroy();
        }
        live = false;
        failed = false;
        web = createWebView();
        web.setVisibility(View.INVISIBLE);
        root.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (status.getText().length() == 0) status.setText(R.string.connecting);
        status.setVisibility(View.VISIBLE);
        // `server` is the server's root address and ends in "/".
        web.loadUrl(server + "display");
    }

    private void pageFailed() {
        if (live) return; // the page is already running and looks after itself
        failed = true;
        status.setText(getString(R.string.unreachable, Uri.parse(server).getHost()));
        handler.removeCallbacks(retry);
        handler.postDelayed(retry, retryMs);
        retryMs = Math.min(retryMs * 2, 30000);
    }

    // ---- choosing the server --------------------------------------------------

    private void buildSetup() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER_HORIZONTAL);
        panel.setBackgroundColor(Color.rgb(0x0b, 0x0d, 0x10));
        panel.setPadding(dp(32), dp(48), dp(32), dp(32));
        panel.setClickable(true); // taps must not fall through to the page behind

        TextView title = label(getString(R.string.setup_title), 28, Color.WHITE);
        TextView help = label(getString(R.string.setup_help), 18, Color.rgb(0xc4, 0xc9, 0xd0));

        address = new EditText(this);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setHint(R.string.setup_hint);
        address.setSingleLine(true);
        address.setTextColor(Color.WHITE);
        address.setHintTextColor(Color.rgb(0x6b, 0x72, 0x7c));
        address.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView v, int actionId, KeyEvent event) {
                connect();
                return true;
            }
        });

        setupError = label("", 16, Color.rgb(0xff, 0x9a, 0x8f));
        setupError.setVisibility(View.GONE);

        Button connect = button(getString(R.string.setup_connect));
        connect.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                connect();
            }
        });
        cancel = button(getString(R.string.setup_cancel));
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                hideSetup();
            }
        });
        Button systemSettings = button(getString(R.string.setup_android_settings));
        systemSettings.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                openAndroidSettings();
            }
        });
        TextView hint = label(getString(R.string.settings_hint), 14, Color.rgb(0x8b, 0x92, 0x9c));

        LinearLayout.LayoutParams wide = new LinearLayout.LayoutParams(dp(480), ViewGroup.LayoutParams.WRAP_CONTENT);
        wide.topMargin = dp(16);
        for (View child : new View[] {title, help, address, setupError, connect, cancel, systemSettings, hint}) {
            panel.addView(child, new LinearLayout.LayoutParams(wide));
        }

        setup = panel;
        setup.setVisibility(View.GONE);
        root.addView(setup, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private TextView label(String text, int sp, int color) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        return view;
    }

    private Button button(String text) {
        Button view = new Button(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        view.setAllCaps(false);
        view.setMinHeight(dp(56));
        return view;
    }

    private void showSetup(boolean canCancel) {
        address.setText(server.isEmpty() ? BuildConfig.DEFAULT_SERVER : server);
        address.setSelection(address.getText().length());
        setupError.setVisibility(View.GONE);
        cancel.setVisibility(canCancel ? View.VISIBLE : View.GONE);
        setup.setVisibility(View.VISIBLE);
        setup.bringToFront();
    }

    private void hideSetup() {
        InputMethodManager keyboard = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (keyboard != null) keyboard.hideSoftInputFromWindow(address.getWindowToken(), 0);
        setup.setVisibility(View.GONE);
        hideSystemBars();
    }

    private void connect() {
        String entered = address.getText().toString().trim();
        if (!entered.isEmpty() && !entered.contains("://")) entered = "https://" + entered;
        Uri uri = Uri.parse(entered);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (uri.getHost() == null || uri.getHost().isEmpty() || !(scheme.equals("http") || scheme.equals("https"))) {
            setupError.setText(R.string.setup_bad_address);
            setupError.setVisibility(View.VISIBLE);
            return;
        }
        // Keep only the server's root; the display page is "display" under it.
        String chosen = scheme + "://" + uri.getEncodedAuthority() + "/";
        boolean changed = !chosen.equals(server);
        server = chosen;
        prefs.edit().putString(KEY_SERVER, server).apply();
        hideSetup();
        if (changed || !live) {
            status.setText(R.string.connecting);
            retryMs = 2000;
            load();
        }
    }

    private void openAndroidSettings() {
        try {
            if (Build.VERSION.SDK_INT >= 23 && isLocked()) stopLockTask();
            startActivity(new Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (RuntimeException ignored) {
            // No settings app, or not allowed: stay where we are.
        }
    }

    // ---- staying on the wall --------------------------------------------------

    /**
     * When the device has been provisioned with this app as device owner, lock
     * it to this app, make it the home screen and keep the screen on whenever
     * it has power. Without that, the app still runs full screen and can be
     * chosen as the home app by hand.
     */
    private void applyKioskPolicies() {
        try {
            DevicePolicyManager policy = (DevicePolicyManager) getSystemService(Context.DEVICE_POLICY_SERVICE);
            if (policy == null || !policy.isDeviceOwnerApp(getPackageName())) return;
            ComponentName admin = new ComponentName(this, AdminReceiver.class);
            policy.setLockTaskPackages(admin, new String[] {getPackageName()});
            IntentFilter home = new IntentFilter(Intent.ACTION_MAIN);
            home.addCategory(Intent.CATEGORY_HOME);
            home.addCategory(Intent.CATEGORY_DEFAULT);
            policy.addPersistentPreferredActivity(admin, home, new ComponentName(this, MainActivity.class));
            // 7 = stay on while on AC, USB or wireless power.
            policy.setGlobalSetting(admin, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, "7");
            if (Build.VERSION.SDK_INT >= 23) policy.setKeyguardDisabled(admin, true);
        } catch (RuntimeException ignored) {
            // Policies are a bonus; the display works without them.
        }
    }

    private boolean isLocked() {
        try {
            android.app.ActivityManager manager = (android.app.ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
            return Build.VERSION.SDK_INT >= 23 && manager != null
                    && manager.getLockTaskModeState() != android.app.ActivityManager.LOCK_TASK_MODE_NONE;
        } catch (RuntimeException e) {
            return false;
        }
    }

    private void lockIfAllowed() {
        try {
            DevicePolicyManager policy = (DevicePolicyManager) getSystemService(Context.DEVICE_POLICY_SERVICE);
            // Only when whitelisted: otherwise Android would show its screen-pinning prompt.
            if (policy != null && policy.isLockTaskPermitted(getPackageName()) && !isLocked()) startLockTask();
        } catch (RuntimeException ignored) {
            // Not permitted on this device.
        }
    }

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemBars();
        lockIfAllowed();
        if (web != null) web.onResume();
    }

    @Override
    protected void onPause() {
        // Deliberately not pausing the page: a wall display keeps running.
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && setup.getVisibility() != View.VISIBLE) hideSystemBars();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (setup.getVisibility() == View.VISIBLE && !server.isEmpty()) hideSetup();
        // Otherwise ignored: nothing leaves the display.
    }

    /** Seven taps in the top-left corner open the server settings; the taps still reach the page. */
    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN && setup.getVisibility() != View.VISIBLE) {
            boolean corner = event.getX() < root.getWidth() * 0.15f && event.getY() < root.getHeight() * 0.15f;
            long now = event.getEventTime();
            if (!corner) {
                cornerTaps = 0;
            } else {
                if (cornerTaps == 0 || now - firstCornerTap > SETTINGS_TAP_WINDOW_MS) {
                    cornerTaps = 0;
                    firstCornerTap = now;
                }
                cornerTaps += 1;
                if (cornerTaps >= SETTINGS_TAPS) {
                    cornerTaps = 0;
                    showSetup(true);
                    return true;
                }
            }
        }
        return super.dispatchTouchEvent(event);
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}

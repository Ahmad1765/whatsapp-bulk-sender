package com.bulksender.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import android.provider.Settings;
import android.text.TextUtils;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

/** Shows the sender's screens, and gives them what only an app can: the phone's contacts. */
public class MainActivity extends Activity {
    private static final int CONTACTS = 1, NOTIFICATIONS = 2, FILE = 3, MICROPHONE = 4;
    private static final String PAGE = "<meta name=viewport content='width=device-width'><body style='background:#F2F4F7;color:#5A6372;font:16px sans-serif;padding:48px 16px'>";

    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView web;
    private boolean failed;
    private boolean askedBattery;
    private boolean inFront;
    private boolean contactsWanted;
    private ValueCallback<Uri[]> picked;
    private PermissionRequest recording;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        web = new WebView(this);
        web.setBackgroundColor(0xFFF2F4F7);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setTextZoom(Math.min(web.getSettings().getTextZoom(), 130)); // his letter size, up to where the screens still fit
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebViewClient(new WebViewClient() {
            // Only the app's own screens open here, because they can ask for the contacts
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return !"127.0.0.1".equals(r.getUrl().getHost()); }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) { if (r.isForMainFrame()) failed = true; }
            @Override public void onPageFinished(WebView v, String url) {
                if (!failed) return;
                showStarting(v); // the sender is still starting
                failed = false;
                main.postDelayed(MainActivity.this::open, 500);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            // The screens ask for the microphone when he taps Voice note. Nothing else is given.
            @Override public void onPermissionRequest(PermissionRequest r) {
                boolean ours = "127.0.0.1".equals(r.getOrigin().getHost()) && java.util.Arrays.asList(r.getResources()).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE);
                if (!ours) { r.deny(); return; }
                recording = r;
                if (allowed(Manifest.permission.RECORD_AUDIO)) answerRecording();
                else requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MICROPHONE);
            }
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (picked != null) picked.onReceiveValue(null);
                picked = callback;
                // Any file type, except for photos and videos: phones label .csv and .vcf files in many ways, and would grey them out
                Intent i = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                String[] types = params.getAcceptTypes();
                if (types.length > 0 && types[0].startsWith("image/")) i.putExtra(Intent.EXTRA_MIME_TYPES, types);
                try { startActivityForResult(i, FILE); } catch (RuntimeException e) { picked = null; return false; }
                return true;
            }
        });
        setContentView(web);
        showStarting(web);
        open();
    }

    private static void showStarting(WebView v) { v.loadDataWithBaseURL(null, PAGE + "Starting", "text/html", "utf-8", null); }

    private void open() {
        if (isDestroyed()) return;
        if (SenderService.failure != null) {
            web.loadDataWithBaseURL(null, PAGE + "<b style='color:#12161C'>The app could not start last time</b><p>Close it and open it again. If this comes back, send a screenshot of this page."
                + "<p>Android " + Build.VERSION.RELEASE + ", " + TextUtils.htmlEncode(Build.MANUFACTURER + " " + Build.MODEL) + ", " + Build.SUPPORTED_ABIS[0]
                + "<pre style='white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px'>" + TextUtils.htmlEncode(SenderService.failure) + "</pre>", "text/html", "utf-8", null);
            return;
        }
        String address = SenderService.address(this);
        if (address == null) main.postDelayed(this::open, 300); else web.loadUrl(address);
    }

    @Override protected void onStart() {
        super.onStart();
        SenderService.visible = true;
        Intent service = new Intent(this, SenderService.class);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(service); else startService(service);
        main.post(checkSending);
    }

    @Override protected void onResume() {
        super.onResume();
        inFront = true;
        if (contactsWanted) loadContacts();
    }

    @Override protected void onPause() {
        inFront = false;
        super.onPause();
    }

    /** The login often finishes while he is still in WhatsApp. Android refuses questions from an app that isn't in front, so this waits. */
    private void loadContacts() {
        contactsWanted = !inFront;
        if (!inFront) return;
        if (allowed(Manifest.permission.READ_CONTACTS)) readContacts();
        else requestPermissions(new String[]{Manifest.permission.READ_CONTACTS}, CONTACTS);
    }

    @Override protected void onStop() {
        SenderService.visible = false;
        if (SenderService.failure != null) finishAffinity();
        main.removeCallbacks(checkSending);
        super.onStop();
    }

    @Override protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        web.destroy();
        super.onDestroy();
        if (SenderService.failure != null) android.os.Process.killProcess(android.os.Process.myPid()); // the next opening tries again
    }

    /** Once a send is going: ask the phone not to stop the app in the background to save battery. */
    private final Runnable checkSending = new Runnable() {
        @SuppressLint("BatteryLife")
        @Override public void run() {
            if (SenderService.sending && !askedBattery) {
                askedBattery = true;
                if (!getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName())) {
                    try { startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); } catch (RuntimeException ignored) { /* not on this phone */ }
                }
            }
            main.postDelayed(this, 2000);
        }
    };

    @Override protected void onActivityResult(int request, int result, Intent data) {
        if (request != FILE || picked == null) return;
        picked.onReceiveValue(result == RESULT_OK && data != null && data.getData() != null ? new Uri[]{data.getData()} : null);
        picked = null;
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        if (request == MICROPHONE) answerRecording();
        if (request != CONTACTS) return;
        if (allowed(Manifest.permission.READ_CONTACTS)) readContacts(); else give("null");
        if (Build.VERSION.SDK_INT >= 33 && !allowed(Manifest.permission.POST_NOTIFICATIONS)) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS); // for the progress of a send
        }
    }

    private void answerRecording() {
        if (recording == null) return;
        if (allowed(Manifest.permission.RECORD_AUDIO)) recording.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE}); else recording.deny();
        recording = null;
    }

    private boolean allowed(String permission) { return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED; }

    private void give(String json) { main.post(() -> web.evaluateJavascript("onPhoneContacts(" + json + ")", null)); }

    private void readContacts() {
        new Thread(() -> {
            JSONArray people = new JSONArray();
            String[] columns = {Phone.DISPLAY_NAME, Phone.NORMALIZED_NUMBER, Phone.NUMBER};
            try (Cursor c = getContentResolver().query(Phone.CONTENT_URI, columns, null, null, null)) {
                while (c != null && c.moveToNext()) {
                    // The phone knows its own country, so its full form of the number is the safest
                    String phone = c.getString(1) != null ? c.getString(1) : c.getString(2);
                    if (phone != null) people.put(new JSONObject().put("name", c.getString(0)).put("phone", phone));
                }
            } catch (Exception e) {
                android.util.Log.e("BulkSender", "Could not read contacts", e);
            }
            // JSON allows these two characters inside text, older JavaScript does not
            give(people.toString().replace(" ", " ").replace(" ", " "));
        }).start();
    }

    /** Back goes to the screen before; from Home it leaves the app, which keeps sending. */
    @Override public void onBackPressed() {
        web.evaluateJavascript("window.appBack ? appBack() : false", done -> { if (!"true".equals(done)) moveTaskToBack(true); });
    }

    /** Opens WhatsApp with the text, photo or video ready. He chooses My status there, so WhatsApp itself posts it. */
    private Intent share(String app, String text, String media, String type) {
        Intent i = new Intent(Intent.ACTION_SEND).setPackage(app).setType(media.isEmpty() ? "text/plain" : type);
        if (!text.isEmpty()) i.putExtra(Intent.EXTRA_TEXT, text);
        if (!media.isEmpty()) {
            Uri uri = Uri.parse("content://" + SharedMedia.ADDRESS + "/" + type + "/" + media);
            i.putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).setClipData(ClipData.newRawUri("", uri));
        }
        return i;
    }

    private class Bridge {
        /** False if there is no WhatsApp on this phone. */
        @JavascriptInterface public boolean postStatus(String text, String media, String type) {
            java.util.List<Intent> found = new java.util.ArrayList<>();
            for (String app : new String[]{"com.whatsapp", "com.whatsapp.w4b"}) {
                if (getPackageManager().getLaunchIntentForPackage(app) != null) found.add(share(app, text, media, type));
            }
            if (found.isEmpty()) return false;
            Intent open = found.get(0);
            // WhatsApp and WhatsApp Business both here: he chooses
            if (found.size() > 1) open = Intent.createChooser(open, "Status").putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{found.get(1)});
            Intent go = open;
            main.post(() -> { try { startActivity(go); } catch (RuntimeException e) { android.util.Log.e("BulkSender", "Could not open WhatsApp", e); } });
            return true;
        }

        @JavascriptInterface public void openWhatsApp() {
            main.post(() -> {
                for (String app : new String[]{"com.whatsapp", "com.whatsapp.w4b"}) {
                    Intent i = getPackageManager().getLaunchIntentForPackage(app);
                    if (i != null) { startActivity(i); return; }
                }
            });
        }

        @JavascriptInterface public void loadContacts() {
            main.post(MainActivity.this::loadContacts);
        }

        @JavascriptInterface public void copy(String text) {
            main.post(() -> getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("code", text)));
        }
    }
}

package com.bulksender.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.content.res.AssetManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.Process;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.URL;
import java.util.Scanner;
import java.util.TimeZone;

/** Runs the sender (server.js, in Node) and keeps the phone from putting it to sleep while messages go out. */
public class SenderService extends Service {
    private static final String TAG = "BulkSender";
    private static final int NOTIFICATION = 1;

    static volatile int port; // where the sender answers, on this phone only; 0 until chosen
    static volatile boolean visible; // the app is on screen
    static volatile boolean sending;
    static volatile String failure; // why the sender did not start last time, to show on screen
    private static boolean started; // Node can only be started once in the life of the process

    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean alive;
    private PowerManager.WakeLock wakeLock;
    private String shown = "";
    private long alarmAt;

    private static native int startNode(String[] vars, String[] args);

    private static File starting(Context c) { return new File(folder(c), "starting"); }

    static File folder(Context c) { return new File(c.getFilesDir(), "sender"); }

    /** The sender's address with its key, or null while it is still starting. */
    static String address(Context c) {
        File key = new File(folder(c), "data/key.txt");
        if (port == 0 || !key.exists()) return null;
        try (InputStream in = new FileInputStream(key)) {
            String k = read(in).trim();
            return k.isEmpty() ? null : "http://127.0.0.1:" + port + "/?key=" + k;
        } catch (IOException e) { return null; }
    }

    private static String text(File f) {
        try (InputStream in = new FileInputStream(f)) { return read(in); } catch (IOException e) { return ""; }
    }

    static String read(InputStream in) {
        Scanner s = new Scanner(in, "UTF-8").useDelimiter("\\A");
        return s.hasNext() ? s.next() : "";
    }

    @Override public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel("sending", "Sending", NotificationManager.IMPORTANCE_LOW);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "bulksender:sending");
        wakeLock.setReferenceCounted(false);
        alive = true;
        startSender();
        new Thread(this::watch, "watch").start();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        shown = "Ready";
        if (intent != null && intent.hasExtra("newDay")) wakeLock.acquire(60_000); // long enough for watch() to see that messages can go out again
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIFICATION, notification(shown), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(NOTIFICATION, notification(shown));
        } catch (RuntimeException e) {
            Log.w(TAG, "Not allowed in the background now", e); // carries on when the app is next opened
            stopSelf();
        }
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        alive = false;
        wakeLock.release();
        super.onDestroy();
    }

    private void startSender() {
        synchronized (SenderService.class) {
            if (started) return;
            // This file is there only while starting. Still there now: it closed before it was ready. Android closes
            // apps all the time, so that is only a failure if there was an error, or if it happens three times in a row.
            File starting = starting(this);
            if (starting.exists()) {
                String log = text(new File(folder(this), "log.txt")).trim();
                if (log.contains("Error:") || log.contains("Exception:") || starting.length() >= 3) { // other parts of Android print here too
                    starting.delete();
                    failure = log;
                    return;
                }
            }
            failure = null;
            started = true;
        }
        Context app = getApplicationContext();
        new Thread(null, () -> {
            try {
                File dir = folder(app);
                unpack(app, dir);
                new File(dir, "log.txt").delete();
                try (OutputStream out = new FileOutputStream(starting(app), true)) { out.write('.'); } // one dot for each try
                try (ServerSocket free = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) { port = free.getLocalPort(); }
                System.loadLibrary("node");
                System.loadLibrary("bridge");
                int code = startNode(new String[]{
                    "PORT", String.valueOf(port), "HOST", "127.0.0.1", "PUBLIC_URL", "http://127.0.0.1",
                    "LOG_FILE", new File(dir, "log.txt").getPath(), "HOME", dir.getPath(), "TMPDIR", app.getCacheDir().getPath(), "TZ", TimeZone.getDefault().getID()
                }, new String[]{"node", new File(dir, "server.mjs").getPath()});
                Log.e(TAG, "The sender stopped with code " + code);
            } catch (Throwable e) {
                Log.e(TAG, "The sender could not start", e);
                try (OutputStream out = new FileOutputStream(new File(folder(app), "log.txt"))) { out.write(Log.getStackTraceString(e).getBytes()); } catch (IOException ignored) { /* nothing more to do */ }
            }
            Process.killProcess(Process.myPid()); // a new process starts clean; a send carries on where it was
        }, "node", 16 << 20).start(); // Node expects more room than the 1 MB a thread normally gets
    }

    /** Copies the sender out of the app package after an install or update. auth/ and data/ are left alone. */
    private static void unpack(Context app, File dir) throws Exception {
        String version = String.valueOf(app.getPackageManager().getPackageInfo(app.getPackageName(), 0).lastUpdateTime);
        File mark = new File(dir, "version.txt");
        if (mark.exists()) try (InputStream in = new FileInputStream(mark)) { if (read(in).equals(version)) return; }
        copy(app.getAssets(), "sender", dir);
        try (OutputStream out = new FileOutputStream(mark)) { out.write(version.getBytes()); }
    }

    private static void copy(AssetManager assets, String from, File to) throws IOException {
        String[] inside = assets.list(from);
        if (inside != null && inside.length > 0) {
            to.mkdirs();
            for (String name : inside) copy(assets, from + "/" + name, new File(to, name));
            return;
        }
        try (InputStream in = assets.open(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[65536];
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
        }
    }

    /** Every few seconds: show progress, stay awake only while messages can go out, and stop when there is nothing to do. */
    private void watch() {
        int quiet = 0;
        while (alive) {
            try { Thread.sleep(4000); } catch (InterruptedException e) { return; }
            JSONObject s = state();
            if (s == null) {
                if (failure != null && !visible) { main.post(this::stopSelf); return; }
                continue; // still starting
            }
            starting(this).delete();
            JSONObject bulk = s.optJSONObject("bulk");
            JSONObject wa = s.optJSONObject("wa");
            String status = bulk == null ? "" : bulk.optString("status");
            boolean linking = wa != null && !wa.isNull("linking"); // he is in WhatsApp now, typing the code
            boolean limit = bulk != null && bulk.optInt("leftToday") == 0;
            sending = status.equals("running");
            if (sending && limit && bulk.optLong("resumesAt") > 0) wakeAt(bulk.optLong("resumesAt"));
            if (sending && !limit) wakeLock.acquire(60_000); else wakeLock.release();

            String text = sending
                ? "Sent " + bulk.optInt("sent") + " of " + bulk.optInt("total") + (limit ? ". Stopped for now, carries on by itself." : "")
                : status.equals("paused") ? "Paused" : "Ready";
            if (!text.equals(shown)) {
                shown = text;
                getSystemService(NotificationManager.class).notify(NOTIFICATION, notification(text));
            }
            // A little patience: right after the code is accepted, WhatsApp connects again
            quiet = sending || linking || visible ? 0 : quiet + 1;
            if (quiet > 30) { main.post(this::stopSelf); return; }
        }
    }

    /** After today's limit the phone may sleep. A sleeping phone runs nothing, so Android wakes it when the next day starts. */
    private void wakeAt(long time) {
        if (time == alarmAt) return;
        alarmAt = time;
        Intent i = new Intent(this, SenderService.class).putExtra("newDay", true);
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent start = Build.VERSION.SDK_INT >= 26 ? PendingIntent.getForegroundService(this, 1, i, flags) : PendingIntent.getService(this, 1, i, flags);
        getSystemService(AlarmManager.class).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time + 5000, start);
    }

    private JSONObject state() {
        String address = address(this);
        if (address == null) return null;
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(address.replace("/?key=", "/api/state?")).openConnection();
            c.setRequestProperty("x-key", address.substring(address.indexOf("key=") + 4));
            c.setConnectTimeout(3000);
            c.setReadTimeout(5000);
            return new JSONObject(read(c.getInputStream()));
        } catch (Exception e) {
            return null;
        } finally { if (c != null) c.disconnect(); }
    }

    private Notification notification(String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "sending") : new Notification.Builder(this);
        return b.setSmallIcon(R.drawable.ic_send).setContentTitle("Bulk Sender").setContentText(text)
            .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true).build();
    }
}

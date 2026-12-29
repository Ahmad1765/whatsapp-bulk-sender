package com.bulksender.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.util.List;

/** Hands a photo or video to WhatsApp for his Status: content://com.bulksender.app.media/image/jpeg/ID. Read only. */
public class SharedMedia extends ContentProvider {
    static final String ADDRESS = "com.bulksender.app.media";

    /** The file for an id, or null. Ids are only letters and digits, so nothing outside the media folder can be asked for. */
    static File file(android.content.Context c, String id) {
        File f = id != null && id.matches("[0-9a-f]{16}") ? new File(SenderService.folder(c), "data/media/" + id) : null;
        return f != null && f.exists() ? f : null;
    }

    @Override public boolean onCreate() { return true; }

    @Override public String getType(Uri uri) {
        List<String> p = uri.getPathSegments();
        return p.size() == 3 ? p.get(0) + "/" + p.get(1) : null;
    }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = file(getContext(), uri.getLastPathSegment());
        if (f == null || !"r".equals(mode)) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override public Cursor query(Uri uri, String[] columns, String where, String[] args, String order) {
        File f = file(getContext(), uri.getLastPathSegment());
        if (columns == null) columns = new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor c = new MatrixCursor(columns);
        if (f == null) return c;
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.SIZE.equals(columns[i])) row[i] = f.length();
            else if (OpenableColumns.DISPLAY_NAME.equals(columns[i])) row[i] = String.valueOf(getType(uri)).startsWith("video/") ? "video.mp4" : "photo.jpg";
        }
        c.addRow(row);
        return c;
    }

    @Override public Uri insert(Uri uri, ContentValues v) { return null; }
    @Override public int delete(Uri uri, String w, String[] a) { return 0; }
    @Override public int update(Uri uri, ContentValues v, String w, String[] a) { return 0; }
}

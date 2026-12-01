package example.apkpreview.gestures;

import android.app.Activity;
import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.util.Log;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.nio.charset.StandardCharsets;
import java.util.zip.CRC32;

public final class Probe extends Activity implements TextWatcher {
    private int clicks;
    private View target;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setFocusableInTouchMode(true);
        target = new View(this);
        target.setBackgroundColor(0xff123456);
        target.setOnClickListener(v -> target.setBackgroundColor(++clicks % 2 == 1 ? 0xff00cc22 : 0xff123456));
        target.setOnLongClickListener(v -> { target.setBackgroundColor(0xffff0066); return true; });
        root.addView(target, new LinearLayout.LayoutParams(-1, 0, 1));
        EditText editor = new EditText(this);
        // Cold boot can recreate the activity when Android finishes applying
        // its configuration. Give the field a stable ID for focus/text restore.
        editor.setId(0x7f010001);
        editor.setHint("Type here");
        editor.setSingleLine(true);
        editor.setShowSoftInputOnFocus(false);
        editor.setOnTouchListener((v, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                target.setBackgroundColor(0xff316944);
                Log.i("ApkPreviewProbe", "editor tap, focused=" + editor.isFocused());
            }
            return false;
        });
        editor.addTextChangedListener(this);
        editor.setOnKeyListener((v, code, event) -> {
            if (code != KeyEvent.KEYCODE_ENTER) return false;
            if (event.getAction() == KeyEvent.ACTION_UP) {
                target.setBackgroundColor(0xff934fa1);
                Log.i("ApkPreviewProbe", "enter");
            }
            return true;
        });
        root.addView(editor, new LinearLayout.LayoutParams(-1, -2));
        ScrollView scroll = new ScrollView(this);
        scroll.setContentDescription("scrollY=0");
        LinearLayout rows = new LinearLayout(this);
        rows.setOrientation(LinearLayout.VERTICAL);
        for (int i = 0; i < 48; i++) {
            TextView row = new TextView(this);
            row.setText("Row " + i);
            rows.addView(row, new LinearLayout.LayoutParams(-1, 160));
        }
        scroll.addView(rows);
        scroll.setOnScrollChangeListener((v, x, y, oldX, oldY) -> {
            scroll.setContentDescription("scrollY=" + y);
            if (editor.length() == 0) {
                if (y > 50) target.setBackgroundColor(0xffffaa00);
            } else if (y != oldY) {
                // Encode the offset; leave space between high byte values to tolerate color rounding.
                int high = (y >>> 8) * 8;
                target.setBackgroundColor(0xff350000 | (high << 8) | (y & 255));
                Log.i("ApkPreviewProbe", "scrolled to " + y);
            }
        });
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
    }

    // The browser checks the field's actual UTF-8 contents through the rendered frame.
    @Override public void onTextChanged(CharSequence value, int start, int before, int count) {
        CRC32 crc = new CRC32();
        crc.update(value.toString().getBytes(StandardCharsets.UTF_8));
        target.setBackgroundColor(0xff000000 | (int) crc.getValue());
        Log.i("ApkPreviewProbe", "text=" + value + " crc=" + Long.toHexString(crc.getValue()));
    }
    @Override public void beforeTextChanged(CharSequence value, int start, int count, int after) {}
    @Override public void afterTextChanged(Editable value) {}
}

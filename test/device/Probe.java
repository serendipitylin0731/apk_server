package example.apkpreview.gestures;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public final class Probe extends Activity {
    private int clicks;
    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        View target = new View(this);
        target.setBackgroundColor(0xff123456);
        target.setOnClickListener(v -> target.setBackgroundColor(++clicks % 2 == 1 ? 0xff00cc22 : 0xff123456));
        target.setOnLongClickListener(v -> { target.setBackgroundColor(0xffff0066); return true; });
        root.addView(target, new LinearLayout.LayoutParams(-1, 0, 1));
        ScrollView scroll = new ScrollView(this);
        LinearLayout rows = new LinearLayout(this);
        rows.setOrientation(LinearLayout.VERTICAL);
        for (int i = 0; i < 48; i++) {
            TextView row = new TextView(this);
            row.setText("Row " + i);
            rows.addView(row, new LinearLayout.LayoutParams(-1, 160));
        }
        scroll.addView(rows);
        scroll.setOnScrollChangeListener((v, x, y, oldX, oldY) -> {
            if (y > 50) target.setBackgroundColor(0xffffaa00);
        });
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
    }
}

package example.apkpreview.smoke;

import android.app.Activity;
import android.os.Bundle;
import android.content.Intent;
import android.content.res.Configuration;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Small real APK fixture: no network, AndroidX, WebView or native libraries. */
public final class PreviewActivities {
    public static final class Main extends Activity {
        private int count;
        private TextView counter;
        private TextView orientation;

        @Override public void onCreate(Bundle saved) {
            super.onCreate(saved);
            String version;
            try { version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; }
            catch (Exception error) { throw new IllegalStateException(error); }
            setTitle("APK Preview " + version);
            LinearLayout root = new LinearLayout(this);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setPadding(24, 24, 24, 24);
            root.setFitsSystemWindows(true);
            TextView title = new TextView(this);
            title.setText("Version " + version);
            title.setTextSize(24);
            root.addView(title);
            orientation = new TextView(this);
            root.addView(orientation);
            counter = new TextView(this);
            counter.setText("Count: 0");
            counter.setTextSize(22);
            root.addView(counter);
            Button add = new Button(this);
            add.setText("Add");
            add.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View view) { counter.setText("Count: " + (++count)); }
            });
            root.addView(add);
            Button detail = new Button(this);
            detail.setText("Open details");
            detail.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View view) { startActivity(new Intent(Main.this, Details.class)); }
            });
            root.addView(detail);
            setContentView(root);
            updateOrientation();
        }
        @Override public void onConfigurationChanged(Configuration config) {
            super.onConfigurationChanged(config);
            updateOrientation();
        }
        private void updateOrientation() {
            Configuration config = getResources().getConfiguration();
            orientation.setText((config.orientation == Configuration.ORIENTATION_LANDSCAPE ? "Landscape" : "Portrait")
                + " " + config.smallestScreenWidthDp + "dp");
        }
    }
    public static final class Details extends Activity {
        @Override public void onCreate(Bundle saved) {
            super.onCreate(saved);
            TextView text = new TextView(this);
            text.setText("Details page");
            text.setTextSize(24);
            setContentView(text);
        }
    }
}

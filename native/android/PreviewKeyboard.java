package io.github.apkpreview.keyboard;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.inputmethodservice.InputMethodService;
import android.util.Base64;
import android.view.inputmethod.InputConnection;
import java.nio.charset.StandardCharsets;

public final class PreviewKeyboard extends InputMethodService {
    private static PreviewKeyboard active;

    @Override public void onCreate() {
        super.onCreate();
        active = this;
    }

    @Override public void onDestroy() {
        active = null;
        super.onDestroy();
    }

    @Override public boolean onEvaluateInputViewShown() { return false; }
    @Override public boolean onEvaluateFullscreenMode() { return false; }

    // The receiver and IME callbacks run on the same main thread. Only the
    // privileged shell can call this component on the plugin's emulator.
    public static final class CommitReceiver extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {
            if (active == null || !active.getCurrentInputStarted()) {
                setResultCode(2);
                return;
            }
            InputConnection editor = active.getCurrentInputConnection();
            if (editor == null) {
                setResultCode(2);
                return;
            }
            String payload = intent.getStringExtra("payload");
            if (payload == null || payload.length() > 16384) return;
            try {
                String text = new String(Base64.decode(payload, Base64.NO_WRAP), StandardCharsets.UTF_8);
                setResultCode(editor.commitText(text, 1) ? 1 : 3);
            } catch (IllegalArgumentException invalidPayload) {
                setResultCode(3);
            }
        }
    }
}

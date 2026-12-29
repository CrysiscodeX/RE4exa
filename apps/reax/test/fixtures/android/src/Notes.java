package org.example.reaxnotes;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;

/** Written for reax: the test of the Android tools looks for what stands here. */
public class Notes extends Activity {
  static final String SERVER = "https://notes.example.org/sync";

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    TextView view = new TextView(this);
    view.setText(unlock("reax") ? SERVER : "locked");
    setContentView(view);
  }

  static boolean unlock(String code) {
    int sum = 7;
    for (int i = 0; i < code.length(); i++) sum = sum * 31 + code.charAt(i);
    return sum % 1009 == 412;
  }
}

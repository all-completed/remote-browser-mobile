package com.allcompleted.rbkeeper;

import android.app.Application;
import android.content.Context;
import android.os.Build;
import android.util.Log;

import java.security.KeyStore;
import java.security.Provider;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

import org.conscrypt.Conscrypt;

/**
 * Makes native HTTPS prefer the post-quantum hybrid key exchange X25519MLKEM768 (issue #22).
 *
 * Android's own TLS library only offers classical groups, so traffic recorded today could be
 * decrypted later. The bundled Conscrypt offers the hybrid group first and the classical ones
 * after it, so a server without the hybrid group works as before.
 *
 * Only the default socket factory of HttpsURLConnection is replaced, which is what
 * CapacitorHttp uses. Conscrypt is deliberately NOT installed as a system-wide security
 * provider: the account key is encrypted through Android Keystore, and that must keep using
 * the platform's own ciphers. The WebView (the Keeper's WebSocket) has its own TLS stack.
 */
public class KeeperApp extends Application {
    private static final String TAG = "KeeperApp";

    // Not onCreate: Firebase's content provider starts before it and also uses HTTPS.
    @Override
    protected void attachBaseContext(Context base) {
        super.attachBaseContext(base);
        // Before Android 8 the platform's HTTP client allows TLS 1.2 at most, whatever the
        // library supports, and the hybrid group exists only in TLS 1.3. Nothing to gain.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            // Android still decides which certificates are trusted, and HttpsURLConnection
            // still checks the host name.
            TrustManagerFactory trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            trust.init((KeyStore) null);
            Provider conscrypt = Conscrypt.newProvider();
            SSLContext tls = SSLContext.getInstance("TLS", conscrypt);
            tls.init(null, trust.getTrustManagers(), null);
            HttpsURLConnection.setDefaultSSLSocketFactory(tls.getSocketFactory());
        } catch (Exception | LinkageError e) {
            // E.g. a CPU type the library is not built for. The app must keep working, so
            // stay on Android's TLS; scripts/tls-probe catches this happening by accident.
            Log.w(TAG, "Bundled TLS library unavailable, native HTTPS stays classical", e);
        }
    }
}

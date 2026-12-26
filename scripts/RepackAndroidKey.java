import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.util.Arrays;
import java.util.HexFormat;

// Only used when provisioning a signing machine or creating a portable backup.
// Keep the private key inside the JDK. Never pass a password in a command line.
final class RepackAndroidKey {
  private static final String ALIAS = "aaphone-release";

  public static void main(String[] args) throws Exception {
    var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    char[] oldStore = input.readLine().toCharArray();
    char[] oldKey = input.readLine().toCharArray();
    char[] newStore = input.readLine().toCharArray();
    char[] newKey = input.readLine().toCharArray();
    try {
      if (newStore.length < 32 || newKey.length < 32) {
        throw new IllegalArgumentException("Use a generated password.");
      }
      var source = KeyStore.getInstance(Path.of(args[0]).toFile(), oldStore);
      if (source.size() != 1) throw new IllegalArgumentException("Expected one signing identity.");
      String alias = source.aliases().nextElement();
      var chain = source.getCertificateChain(alias);
      if (chain == null || chain.length == 0) throw new IllegalArgumentException("Missing certificate.");
      byte[] fingerprint = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
      if (!HexFormat.of().formatHex(fingerprint).equals(args[2])) {
        throw new IllegalArgumentException("Wrong Android release certificate.");
      }
      var key = (PrivateKey) source.getKey(alias, oldKey);
      var target = KeyStore.getInstance("PKCS12");
      target.load(null, null);
      target.setKeyEntry(ALIAS, key, newKey, chain);
      var destination = Path.of(args[1]);
      try (var out = Files.newOutputStream(destination, StandardOpenOption.CREATE_NEW)) {
        target.store(out, newStore);
      }
      var check = KeyStore.getInstance(destination.toFile(), newStore);
      if (!chain[0].equals(check.getCertificate(ALIAS)) || !key.equals(check.getKey(ALIAS, newKey))) {
        throw new IllegalStateException("Signing identity did not survive the export.");
      }
    } finally {
      for (char[] password : new char[][] {oldStore, oldKey, newStore, newKey}) {
        Arrays.fill(password, '\0');
      }
    }
  }
}

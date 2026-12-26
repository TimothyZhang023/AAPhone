package dev.aaphone.bridge;

import java.util.LinkedHashSet;
import java.util.regex.Pattern;

/** Pure filtering and redaction. Runs before persisting or transmitting any content. */
final class NotificationPolicy {
  private static final Pattern PRIVATE =
      Pattern.compile(
          "(?iu)sensitive notification content"
              + " hidden|已隐藏敏感通知|已隐藏敏感内容|验证码|校验码|动态(码|口令|密码)|一次性(密码|口令|代码)|登录码|安全码|提取码|取件码|支付(码|密码)|\\b(otp|passcode|password|2fa|pin)\\b|(?:verification|security|login|one["
              + " -]time|sign[ -]in|access|auth(?:entication)?)["
              + " -]?(?:code|pin|password)|\\bcode\\s*(?:is|:|=)?\\s*\\d{4,8}");

  private NotificationPolicy() {}

  private static final Pattern PACKAGE =
      Pattern.compile("[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)*");

  static String packages(String input) {
    LinkedHashSet<String> packages = new LinkedHashSet<>();
    for (String pkg : input.split("[,，\\s]+")) {
      if (pkg.isEmpty()) continue;
      if (pkg.length() > 255 || !PACKAGE.matcher(pkg).matches()) {
        throw new IllegalArgumentException("Invalid package name");
      }
      packages.add(pkg);
    }
    return String.join(",", packages);
  }

  static boolean allows(String allowed, String source, String ownPackage) {
    return allowed.isEmpty()
        || ownPackage.equals(source)
        || ("," + allowed + ",").contains("," + source + ",");
  }

  static String clean(CharSequence field, int limit) {
    if (field == null || limit < 1) return "";
    String text = field.toString().replace('\0', ' ').trim();
    int end = Math.min(limit, text.length());
    if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) end--;
    return text.substring(0, end);
  }

  static final class Preview {
    final String title;
    final String body;
    final boolean redacted;

    Preview(String title, String body, boolean redacted) {
      this.title = title;
      this.body = body;
      this.redacted = redacted;
    }
  }

  static Preview preview(
      CharSequence heading,
      CharSequence big,
      CharSequence shortText,
      boolean secret,
      boolean titlesOnly) {
    String title = clean(heading, 256);
    String body = clean(big, 2048);
    String alternate = clean(shortText, 2048);
    if (body.isEmpty()) body = alternate;
    if (title.isEmpty() && (body.isEmpty() || titlesOnly)) return null;
    if (secret || PRIVATE.matcher(title + "\n" + body + "\n" + alternate).find()) {
      return new Preview("Sensitive notification content hidden", "", true);
    }
    return new Preview(title, titlesOnly ? "" : body, false);
  }
}

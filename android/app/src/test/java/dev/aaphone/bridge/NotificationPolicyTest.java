package dev.aaphone.bridge;

import static org.junit.Assert.*;

import org.junit.Test;

public class NotificationPolicyTest {
  @Test
  public void normalizedApplicationList() {
    assertEquals("app.one,app.two", NotificationPolicy.packages(" app.one，app.two\napp.one "));
    assertEquals("", NotificationPolicy.packages("   "));
    for (String value : new String[] {"a..b", "a;bad", "_private.app", ".name", "application."}) {
      assertThrows(IllegalArgumentException.class, () -> NotificationPolicy.packages(value));
    }
    assertNull(NotificationPolicy.preview("", null, "no title", false, true));
  }

  @Test
  public void exactAllowlistAndOwnTestChannel() {
    assertTrue(NotificationPolicy.allows("", "app.one", "self"));
    assertTrue(NotificationPolicy.allows("app.one,app.two", "app.two", "self"));
    assertFalse(NotificationPolicy.allows("app.one,app.two", "app", "self"));
    assertFalse(NotificationPolicy.allows("app.one", "app.one.suffix", "self"));
    assertTrue(NotificationPolicy.allows("app.one", "self", "self"));
  }

  @Test
  public void otpAndSecretNotificationsAreRedactedBeforePersistence() {
    for (String content :
        new String[] {
          "短信验证码 848224",
          "OTP is 3333",
          "Sign-in code 8899",
          "Sensitive notification content hidden",
          "取件码 9988"
        }) {
      NotificationPolicy.Preview p =
          NotificationPolicy.preview("title", null, content, false, false);
      assertTrue(p.redacted);
      assertEquals("Sensitive notification content hidden", p.title);
      assertEquals("", p.body);
    }
    assertTrue(NotificationPolicy.preview("secret", null, "body", true, false).redacted);
    assertTrue(NotificationPolicy.preview("563882", "big", "验证码", false, true).redacted);
  }

  @Test
  public void titleOnlyAndEmptyFallback() {
    assertEquals("", NotificationPolicy.preview("t", "正文", null, false, true).body);
    assertEquals("正文", NotificationPolicy.preview("t", null, "正文", false, false).body);
    assertEquals("长消息", NotificationPolicy.preview("t", "长消息", "short", false, false).body);
    assertNull(NotificationPolicy.preview(null, " ", "", false, true));
  }

  @Test
  public void truncationPreservesUnicode() {
    assertEquals("A", NotificationPolicy.clean("A🍵B", 2));
    assertEquals("A🍵", NotificationPolicy.clean("A🍵B", 3));
    assertEquals("a b", NotificationPolicy.clean("a\0b", 4));
  }
}

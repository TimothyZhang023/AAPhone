package dev.aaphone.bridge;

import static org.junit.Assert.*;

import org.junit.Test;

public final class SyncPolicyTest {
  @Test
  public void optInAndEveryPermissionAreRequiredToRestore() {
    for (int mask = 0; mask < 32; mask++) {
      SyncPolicy.Gate gate =
          SyncPolicy.gate((mask & 2) != 0, (mask & 4) != 0, (mask & 8) != 0, (mask & 16) != 0);
      assertEquals(mask == 31, SyncPolicy.shouldRun((mask & 1) != 0, gate));
    }
    assertEquals(SyncPolicy.Gate.PAUSED, SyncPolicy.gate(false, false, false, false));
    assertEquals(SyncPolicy.Gate.LISTENER, SyncPolicy.gate(true, false, true, true));
    assertEquals(SyncPolicy.Gate.NOTIFICATIONS, SyncPolicy.gate(true, true, false, true));
    assertEquals(SyncPolicy.Gate.CHANNEL, SyncPolicy.gate(true, true, true, false));
  }

  @Test
  public void retryDoesNotSpinOrOverflow() {
    assertEquals(2000, SyncPolicy.retryDelay(0));
    assertEquals(4000, SyncPolicy.retryDelay(1));
    assertEquals(64000, SyncPolicy.retryDelay(Integer.MAX_VALUE));
  }

  @Test
  public void previousOrLateTestCannotGiveFalseSuccess() {
    assertEquals(SyncPolicy.TestState.NONE, SyncPolicy.testState(0, 0, 4));
    assertEquals(SyncPolicy.TestState.WAITING, SyncPolicy.testState(1000, 900, 2000));
    assertEquals(SyncPolicy.TestState.UNCONFIRMED, SyncPolicy.testState(1000, 900, 61000));
    assertEquals(SyncPolicy.TestState.UNCONFIRMED, SyncPolicy.testState(1000, 0, 200));
    assertEquals(SyncPolicy.TestState.DELIVERED, SyncPolicy.testState(1000, 2500, 62000));
  }
}

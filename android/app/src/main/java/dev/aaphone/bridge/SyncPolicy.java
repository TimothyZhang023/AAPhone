package dev.aaphone.bridge;

/** Decisions shared by the setup screen, the foreground relay and the boot receiver. */
final class SyncPolicy {
  private SyncPolicy() {}

  enum Gate {
    PAUSED,
    LISTENER,
    NOTIFICATIONS,
    CHANNEL,
    READY
  }

  static Gate gate(boolean sharing, boolean access, boolean notifications, boolean channel) {
    if (!sharing) return Gate.PAUSED;
    if (!access) return Gate.LISTENER;
    if (!notifications) return Gate.NOTIFICATIONS;
    if (!channel) return Gate.CHANNEL;
    return Gate.READY;
  }

  static boolean shouldRun(boolean optedIn, Gate gate) {
    return optedIn && gate == Gate.READY;
  }

  static long retryDelay(int failures) {
    return 2000L << Math.min(5, Math.max(0, failures));
  }

  enum TestState {
    NONE,
    WAITING,
    DELIVERED,
    UNCONFIRMED
  }

  static TestState testState(long requested, long acknowledged, long now) {
    if (requested <= 0) return TestState.NONE;
    if (acknowledged >= requested) return TestState.DELIVERED;
    if (now < requested || now - requested >= 60000) return TestState.UNCONFIRMED;
    return TestState.WAITING;
  }
}

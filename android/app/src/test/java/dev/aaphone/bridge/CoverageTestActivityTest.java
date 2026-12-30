package dev.aaphone.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import dev.aaphone.bridge.CoverageTestActivity.Sampling;
import java.util.Random;
import org.junit.Test;

public final class CoverageTestActivityTest {
  @Test
  public void variationIsSymmetricAndNeverShortensTheWaitBelowTenMilliseconds() {
    assertEquals(70, Sampling.delay(100, 30, 0));
    assertEquals(100, Sampling.delay(100, 30, .5));
    assertEquals(130, Sampling.delay(100, 30, .999));
    assertEquals(10, Sampling.delay(10, 30, 0));
    assertEquals(10, Sampling.delay(100, 100, 0));
    assertEquals(42, Sampling.delay(42, 0, .9));
  }

  @Test
  public void pressFitsInsideEachSampleInterval() {
    Random random = new Random(42);
    for (int[] limits : new int[][] {{10, 5, 8}, {100, 50, 80}, {120000, 65, 105}}) {
      int seen = Sampling.hold(limits[0], random);
      boolean varied = false;
      for (int i = 0; i < 100; i++) {
        int hold = Sampling.hold(limits[0], random);
        assertTrue(hold >= limits[1] && hold <= limits[2]);
        varied |= hold != seen;
      }
      assertTrue(varied);
    }
  }

  @Test
  public void gridCoversTheWholeSelection() {
    assertEquals(0, Sampling.cell(0f, 0f));
    assertEquals(59, Sampling.cell(.95f, .5f));
    assertEquals(99, Sampling.cell(Math.nextDown(1f), Math.nextDown(1f)));
  }
}

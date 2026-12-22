import { describe, it, expect, vi, afterEach } from "vitest";
import path from "node:path";
import { StudioBridge, PLAYTEST_HOLD_MS } from "../../src/core/studio/bridge";
import { tmpDir, logger } from "../helpers";

function fakeEngine(root: string) {
  return {
    root,
    on() {},
    lease: { holderClientId: null, holderName: null, generation: 0, expiresAt: null },
    store: { allRemote: () => [], lastRevision: () => 0 },
    releaseStudioLease: async () => undefined,
    myClientId: () => null,
    conn: { isOpen: () => false },
    studioPresence: null,
  } as never;
}

describe("studio playtest pause", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resumes studio writes by itself once the playtest window has expired", () => {
    vi.useFakeTimers();
    const settings = { linkedPlaceId: () => 1, setLinkedPlaceId: () => undefined, overlapConfirmed: () => true };
    const bridge = new StudioBridge(fakeEngine(tmpDir()), path.join(tmpDir(), "studio"), logger.child("playtest"), settings);
    const { pairId } = bridge.requestPair({ placeId: 1, gameId: 1, placeName: "P", studioSessionId: "s", pluginVersion: "t", mode: "edit" });
    expect(bridge.approvePair(pairId)).toBe(true);
    const pair = bridge.pairStatus(pairId);
    const sess = bridge.authenticate(pair.sessionId!, pair.token!)!;
    expect(sess).not.toBeNull();
    const info = { placeId: 1, gameId: 1, placeName: "P" };
    const reconcile = vi.spyOn(bridge, "reconcile").mockResolvedValue(undefined);
    const states: string[] = [];
    bridge.on("status", (s: { state: string }) => states.push(s.state));

    bridge.heartbeat(sess, { mode: "edit", ...info });
    bridge.heartbeat(sess, { mode: "playtest", ...info });
    expect(bridge.state()).toBe("playtest_paused");

    vi.advanceTimersByTime(10_000);
    bridge.heartbeat(sess, { mode: "edit", ...info });
    bridge.heartbeat(sess, { mode: "playtest", ...info });
    vi.advanceTimersByTime(PLAYTEST_HOLD_MS - 1_000);
    expect(bridge.state()).toBe("playtest_paused");
    expect(reconcile).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000 + 100 + 300 + 50);
    expect(bridge.state()).not.toBe("playtest_paused");
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).not.toBe("playtest_paused");
    bridge.dispose();
  });
});

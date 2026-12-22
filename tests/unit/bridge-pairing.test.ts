import { describe, it, expect } from "vitest";
import path from "node:path";
import { StudioBridge } from "../../src/core/studio/bridge";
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

describe("studio pairing persistence", () => {
  it("an approved plugin pairing survives an app restart; wrong tokens are refused", () => {
    const root = tmpDir();
    const data = path.join(tmpDir(), "studio");
    const settings = { linkedPlaceId: () => 1, setLinkedPlaceId: () => undefined, overlapConfirmed: () => true };
    const b1 = new StudioBridge(fakeEngine(root), data, logger.child("b1"), settings);
    const { pairId } = b1.requestPair({ placeId: 1, gameId: 1, placeName: "P", studioSessionId: "s", pluginVersion: "t", mode: "edit" });
    expect(b1.approvePair(pairId)).toBe(true);
    const st = b1.pairStatus(pairId);
    expect(st.status).toBe("approved");
    b1.dispose();
    const b2 = new StudioBridge(fakeEngine(root), data, logger.child("b2"), settings);
    expect(b2.authenticate(st.sessionId!, st.token!)).not.toBeNull();
    expect(b2.authenticate(st.sessionId!, "wrong-token")).toBeNull();
    expect(b2.authenticate(st.sessionId!, "")).toBeNull();
    b2.dispose();
  });
});

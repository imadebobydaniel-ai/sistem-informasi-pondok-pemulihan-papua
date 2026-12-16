import test from "node:test";
import assert from "node:assert/strict";
import { createFirestoreIdentityReader } from "../firestore-identity.ts";

test("Firestore accepts an explicit IPv4 loopback port only for demo projects", async () => {
  const apiOrigin = "http://127.0.0.1:58180";
  const projectId = "demo-sipapua-r9c2";
  const reader = createFirestoreIdentityReader({
    apiOrigin,
    projectId,
    fetcher: async (url) => {
      assert.equal(url.origin, apiOrigin);
      assert.equal(url.pathname, "/v1/projects/demo-sipapua-r9c2/databases/(default)/documents/users/synthetic");
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(await reader.readDocument("users", "synthetic", "synthetic"), null);

  for (const origin of ["http://127.0.0.1", "http://127.0.0.2:58180", "http://192.0.2.1:58180", apiOrigin + "/path"]) {
    assert.throws(() => createFirestoreIdentityReader({ projectId, apiOrigin: origin }), /firestore_origin_denied/);
  }
  assert.throws(() => createFirestoreIdentityReader({ projectId: "non-demo-project", apiOrigin }), /firestore_origin_denied/);
});

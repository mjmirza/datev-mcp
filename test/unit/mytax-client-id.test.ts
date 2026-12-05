import { test } from "node:test";
import assert from "node:assert/strict";
import type { FetchLike } from "../../src/auth/token-client.js";
import { CallError } from "../../src/api/client.js";
import { clearClientGate, gateCall } from "../../src/api/client-gate.js";
import { getOperation } from "../../src/tools/catalog.js";

// MyTax names a client by DATEV's three-part ClientId: consultant, client and base number.
const op = getOperation("my-tax-income-tax-documents.getincometaxyears")!;
const hr = getOperation("hr-exports.gettaxpaymentsbyemployeeid")!;

function deps(answer: (path: string) => Response) {
  clearClientGate();
  const seen: string[] = [];
  const fetch: FetchLike = async (u) => {
    const path = new URL(String(u)).pathname;
    seen.push(path);
    return answer(path);
  };
  return { seen, deps: { env: "sandbox" as const, creds: { clientId: "c" }, token: async () => "T", fetch, sleep: async () => undefined } };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a three-part MyTax client id passes the gate and is checked in full with DATEV", async () => {
  const d = deps(() => json(200, { client_id: "548615-2005-2005", client_name: "Mustermann Thomas" }));
  const client = await gateCall(op, { "client-id": "548615-2005-2005" }, undefined, d.deps);
  assert.equal(client?.client_id, "548615-2005-2005");
  assert.equal(d.seen.length, 1);
  assert.match(d.seen[0]!, /\/clients\/548615-2005-2005$/);
});

test("a three-part MyTax client id DATEV does not permit is still refused, nothing else is sent", async () => {
  const d = deps(() => json(403, {}));
  await assert.rejects(gateCall(op, { "client-id": "548615-2005-2005" }, undefined, d.deps), (e: unknown) => e instanceof CallError && /could not be confirmed/.test(e.message));
  assert.equal(d.seen.length, 1, "only the permission read reached DATEV");
});

test("malformed MyTax client ids are refused before DATEV is asked", async () => {
  for (const bad of ["455148-1", "048615-2005-2005", "548615-0-2005", "548615-2005-02005", "548615-2005-2005-1", "548615-2005-", "abc"]) {
    const d = deps(() => json(200, {}));
    await assert.rejects(gateCall(op, { "client-id": bad }, undefined, d.deps), CallError, bad);
    assert.equal(d.seen.length, 0, bad);
  }
});

test("other services keep the two-part consultant-client number", async () => {
  const d = deps(() => json(200, {}));
  await assert.rejects(gateCall(hr, { "client-id": "548615-2005-2005", "employee-id": "00001" }, undefined, d.deps), /consultant-client number such as 455148-1/);
  assert.equal(d.seen.length, 0);
});

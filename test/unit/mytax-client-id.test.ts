import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "../../src/auth/token-client.js";
import { CallError } from "../../src/api/client.js";
import { clearClientGate, gateCall } from "../../src/api/client-gate.js";
import { localize, localizeApproval } from "../../src/i18n.js";
import { getOperation } from "../../src/tools/catalog.js";
import { registerGenericTools } from "../../src/tools/generic.js";
import { registerUploadTools } from "../../src/tools/upload.js";

process.env.DATEV_MCP_SESSION_KEY ??= "33".repeat(32);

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

// The real write path: preview, the person's approval, then the send, through datev_call and datev_upload_file.
const MYTAX = "https://mytax-income-tax-documents.api.datev.de";
const ID = "548615-2005-2005";

async function writeHarness(answer: (method: string, path: string) => Response) {
  clearClientGate();
  const seen: { method: string; url: string }[] = [];
  const fetch: FetchLike = async (u, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    seen.push({ method, url: String(u) });
    return answer(method, new URL(String(u)).pathname);
  };
  const server = new McpServer({ name: "t", version: "0" });
  const d = () => ({ env: "sandbox" as const, creds: { clientId: "c", clientSecret: "s" }, token: async () => "T", fetch, sleep: async () => undefined });
  registerGenericTools(server, d);
  registerUploadTools(server, d);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: { form: {} } } });
  const asked: string[] = [];
  c.setRequestHandler(ElicitRequestSchema, async (req) => (asked.push(String(req.params.message)), { action: "accept", content: { approve: true } }));
  await c.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content[0]!.text };
  };
  // Preview, then confirm with its token: the same two steps a person goes through.
  const confirmed = async (name: string, args: Record<string, unknown>) => {
    const preview = await call(name, args);
    if (preview.error) return { preview, sent: preview };
    return { preview, sent: await call(name, { ...args, confirm: true, confirm_token: JSON.parse(preview.text).confirm_token }) };
  };
  return { seen, asked, confirmed };
}

const mytaxClient = { client_id: ID, client_name: "Mustermann Thomas", client_lueid: "6543210987654321098", client_zmoid: "212ec03f-107a-4b2a-93b6-531ec6b4714b" };
const granted = (method: string, path: string) => (method === "GET" && path.endsWith(`/clients/${ID}`) ? json(200, mytaxClient) : json(201, { id: "ok" }));
const dir = mkdtempSync(join(tmpdir(), "datev-mytax-"));
const pdf = join(dir, "beleg.pdf");
writeFileSync(pdf, "%PDF-1.4 test");

const writes: [string, Record<string, unknown>][] = [
  ["datev_call", { operation_id: "my-tax-income-tax-documents.createincometaxyear", path_params: { "client-id": ID }, body: { tax_year: 2025 } }],
  ["datev_upload_file", { operation_id: "my-tax-income-tax-documents.saveincometaxdocument", path_params: { "client-id": ID, "tax-year": "2025", "folder-id": "c9c6378c-0d17-1111-b58a-ca0ba9ee05e1" }, files: { file: pdf }, fields: { document: { source: "test" } } }],
];

for (const [tool, args] of writes) {
  test(`${tool}: a confirmed MyTax write reads the full id with getClient before the POST, at MyTax's origin`, async () => {
    const h = await writeHarness(granted);
    const r = await h.confirmed(tool, args);
    assert.equal(r.sent.error, false, r.sent.text);
    assert.deepEqual(h.seen.map((s) => s.method), ["GET", "POST"]);
    assert.ok(h.seen.every((s) => s.url.startsWith(`${MYTAX}/platform-sandbox/v1/clients/${ID}`)), JSON.stringify(h.seen));
    assert.equal(new URL(h.seen[0]!.url).pathname, `/platform-sandbox/v1/clients/${ID}`);
  });

  test(`${tool}: a MyTax client DATEV denies gets no POST at all`, async () => {
    const h = await writeHarness((method) => (method === "GET" ? json(403, {}) : json(201, {})));
    const r = await h.confirmed(tool, args);
    assert.equal(r.sent.error, true);
    assert.match(r.sent.text, /could not be confirmed/);
    assert.equal(h.seen.filter((s) => s.method !== "GET").length, 0);
    assert.equal(h.asked.length, 0, "the person is never asked to approve a denied client");
  });

  test(`${tool}: preview and approval name the MyTax client and its base number`, async () => {
    const h = await writeHarness(granted);
    const r = await h.confirmed(tool, args);
    assert.deepEqual(JSON.parse(r.preview.text).client, { name: "Mustermann Thomas", consultant_number: 548615, client_number: 2005, base_number: 2005 });
    assert.equal(h.asked.length, 1);
    assert.match(h.asked[0]!, /Client: Mustermann Thomas \(consultant 548615, client 2005, base 2005\)/);
  });
}

test("a two-part number for MyTax asks for the three-part consultant-client-base number", async () => {
  const d = deps(() => json(200, {}));
  await assert.rejects(gateCall(op, { "client-id": "455148-1" }, undefined, d.deps), /"455148-1" is not a consultant-client-base number such as 548615-2005-2005/);
  assert.equal(localize(`"455148-1" is not a consultant-client-base number such as 548615-2005-2005.`, "de"), `"455148-1" ist keine Berater-Mandanten-Basisnummer wie 548615-2005-2005.`);
});

test("the German approval names the MyTax client with its base number", () => {
  assert.match(localizeApproval("Client: Mustermann Thomas (consultant 548615, client 2005, base 2005)", "de"), /Mustermann Thomas \(Berater 548615, Mandant 2005, Basis 2005\)/);
});
